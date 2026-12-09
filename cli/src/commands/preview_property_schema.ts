import { request, isFetchError } from '../common/fetch'
import { logger } from '../common/logging'
import { FigmaRestApi, getHeaders } from '../connect/figma_rest_api'
import {
  mergeNestedProperties,
  normalizePropKey,
  type AvailableProperty,
} from '../connect/property_combinations'

/**
 * Outcome of fetching a component's property definitions.
 * - `ok`: definitions were found (includes VARIANT axes).
 * - `empty`: the node has no root properties/variants. Nested instance properties
 *   may still be available when requested.
 * - `error`: the fetch failed (network / non-200), e.g. the token is missing a
 *   required scope (Code Connect: Write and File content: Read).
 */
export type ComponentPropertyDefinitionsResult =
  | {
      status: 'ok'
      defs: Record<string, FigmaRestApi.ComponentPropertyDefinition>
      nestedProperties?: AvailableProperty[]
    }
  | { status: 'empty'; nestedProperties?: AvailableProperty[] }
  | { status: 'error' }

/** A single node's schema plus its parent COMPONENT_SET id (set only for a variant child). */
type NodeSchemaResult =
  | {
      status: 'ok'
      defs: Record<string, FigmaRestApi.ComponentPropertyDefinition>
      componentSetId?: string
      fetchedNode?: FetchedNode
    }
  | { status: 'empty'; componentSetId?: string; fetchedNode?: FetchedNode }
  | { status: 'error' }

// Keep the comma-separated `ids` query comfortably below common URL limits while still
// loading a few hundred components from the same design-system file together.
const PROPERTY_SCHEMA_BATCH_SIZE = 200

type FetchedNode = {
  document?: PropertyNode
  // Per-node component metadata; a variant member carries its parent set id here.
  components?: Record<string, { componentSetId?: string; key?: string; remote?: boolean }>
}

type PropertyNode = {
  type?: string
  name: string
  visible?: boolean
  componentId?: string
  componentProperties?: Record<
    string,
    { type: FigmaRestApi.ComponentPropertyType; value: string | boolean }
  >
  componentPropertyDefinitions?: Record<string, FigmaRestApi.ComponentPropertyDefinition>
  children?: PropertyNode[]
}

type NestedPropertyOptions = {
  /** Omit to load options for every nested variant property, as needed by --inspect or bare --all. */
  variantPropertyNames?: string[]
}

/**
 * Fetch property definitions for several nodes in one REST `files/:key/nodes` request.
 * That endpoint accepts comma-separated IDs, and loading the same file once per node is
 * especially expensive for large design-system files.
 */
async function fetchNodeSchemaBatch(
  baseApiUrl: string,
  fileKey: string,
  nodeIds: string[],
  accessToken: string,
): Promise<Record<string, NodeSchemaResult>> {
  try {
    const nodesUrl = `${baseApiUrl}/files/${fileKey}/nodes?ids=${nodeIds.join(',')}`
    const resp = await request.get<{
      nodes: Record<string, FetchedNode | null>
    }>(nodesUrl, { headers: getHeaders(accessToken) })
    if (resp.response.status !== 200) {
      logger.debug(`files/nodes returned ${resp.response.status} for ${nodeIds.length} node(s)`)
      return Object.fromEntries(nodeIds.map((nodeId) => [nodeId, { status: 'error' }]))
    }

    return Object.fromEntries(
      nodeIds.map((nodeId): [string, NodeSchemaResult] => {
        const node = resp.data.nodes?.[nodeId]
        const componentSetId = node?.components?.[nodeId]?.componentSetId || undefined
        const defs = node?.document?.componentPropertyDefinitions
        if (defs && Object.keys(defs).length > 0) {
          return [nodeId, { status: 'ok', defs, componentSetId, fetchedNode: node ?? undefined }]
        }
        logger.debug(`files/nodes returned no componentPropertyDefinitions for ${nodeId}`)
        return [nodeId, { status: 'empty', componentSetId, fetchedNode: node ?? undefined }]
      }),
    )
  } catch (err) {
    const detail = isFetchError(err)
      ? err.response
        ? `status ${err.response.status}`
        : err.message
      : String(err)
    logger.debug(`files/nodes fetch failed for ${nodeIds.length} node(s) (${detail})`)
    return Object.fromEntries(nodeIds.map((nodeId) => [nodeId, { status: 'error' }]))
  }
}

async function fetchNodeSchemas(
  baseApiUrl: string,
  fileKey: string,
  nodeIds: string[],
  accessToken: string,
): Promise<Record<string, NodeSchemaResult>> {
  const results: Record<string, NodeSchemaResult> = {}
  const uniqueNodeIds = [...new Set(nodeIds)]
  for (let i = 0; i < uniqueNodeIds.length; i += PROPERTY_SCHEMA_BATCH_SIZE) {
    const batch = uniqueNodeIds.slice(i, i + PROPERTY_SCHEMA_BATCH_SIZE)
    Object.assign(results, await fetchNodeSchemaBatch(baseApiUrl, fileKey, batch, accessToken))
  }
  return results
}

/**
 * Fetch components' property definitions in batches: first the requested nodes, then
 * any parent component sets discovered in those responses.
 */
export async function fetchComponentPropertyDefinitionsBatch(
  baseApiUrl: string,
  fileKey: string,
  nodeIds: string[],
  accessToken: string,
  nestedOptions?: NestedPropertyOptions,
): Promise<Record<string, ComponentPropertyDefinitionsResult>> {
  const uniqueNodeIds = [...new Set(nodeIds)]
  const nodeSchemas = await fetchNodeSchemas(baseApiUrl, fileKey, uniqueNodeIds, accessToken)
  const requestedNodeIds = new Set(uniqueNodeIds)
  const componentSetIds = [
    ...new Set(
      Object.values(nodeSchemas)
        .map((node) => (node.status === 'error' ? undefined : node.componentSetId))
        .filter((id): id is string => !!id && !requestedNodeIds.has(id)),
    ),
  ]
  const componentSetSchemas = await fetchNodeSchemas(
    baseApiUrl,
    fileKey,
    componentSetIds,
    accessToken,
  )
  const nestedByNodeId = nestedOptions
    ? await fetchNestedProperties(baseApiUrl, fileKey, nodeSchemas, accessToken, nestedOptions)
    : {}

  return Object.fromEntries(
    uniqueNodeIds.map((nodeId): [string, ComponentPropertyDefinitionsResult] => {
      const node = nodeSchemas[nodeId] ?? { status: 'error' }
      if (node.status === 'error') return [nodeId, { status: 'error' }]
      const nested = nestedByNodeId[nodeId]?.length
        ? { nestedProperties: nestedByNodeId[nodeId] }
        : {}

      // Variant child → resolve to the parent COMPONENT_SET (whose schema carries the
      // variant axes). Fall back to the variant's own defs if the set can't be fetched.
      if (node.componentSetId) {
        const set = nodeSchemas[node.componentSetId] ?? componentSetSchemas[node.componentSetId]
        if (set?.status === 'ok') return [nodeId, { status: 'ok', defs: set.defs, ...nested }]
        logger.debug(
          `Component set ${node.componentSetId} for variant ${nodeId} had no usable schema ` +
            `(${set?.status ?? 'error'}); using the variant's own definitions`,
        )
      }

      return [
        nodeId,
        node.status === 'ok'
          ? { status: 'ok', defs: node.defs, ...nested }
          : { status: 'empty', ...nested },
      ]
    }),
  )
}

/** Fetch one component's property definitions. */
export async function fetchComponentPropertyDefinitions(
  baseApiUrl: string,
  fileKey: string,
  nodeId: string,
  accessToken: string,
  nestedOptions?: NestedPropertyOptions,
): Promise<ComponentPropertyDefinitionsResult> {
  const results = await fetchComponentPropertyDefinitionsBatch(
    baseApiUrl,
    fileKey,
    [nodeId],
    accessToken,
    nestedOptions,
  )

  return results[nodeId] ?? { status: 'error' }
}

/** First matching instance per layer name, separately for each eligible parent variant. */
function nestedInstances(document?: PropertyNode): PropertyNode[] {
  if (!document) return []
  const roots =
    document.type === 'COMPONENT_SET'
      ? (document.children ?? []).filter((child) => child.visible !== false)
      : [document]
  const instances: PropertyNode[] = []
  for (const root of roots) {
    const seenNames = new Set<string>()
    const stack = [...(root.children ?? [])].reverse()
    while (stack.length) {
      const node = stack.pop()!
      if (node.visible === false) continue
      if (node.type === 'INSTANCE' && node.name && !seenNames.has(node.name)) {
        seenNames.add(node.name)
        instances.push(node)
      }
      stack.push(...[...(node.children ?? [])].reverse())
    }
  }
  return instances
}

/** Resolve local and library component schemas, batching definitions by source file. */
async function fetchNestedVariantDefinitions(
  baseApiUrl: string,
  fileKey: string,
  componentIds: Set<string>,
  components: NonNullable<FetchedNode['components']>,
  accessToken: string,
): Promise<Map<string, Record<string, FigmaRestApi.ComponentPropertyDefinition>>> {
  const locations = new Map<string, { fileKey: string; nodeId: string }>()
  for (const id of componentIds) {
    const component = components[id]
    if (!component?.remote) {
      locations.set(id, { fileKey, nodeId: component?.componentSetId ?? id })
    } else if (component.key) {
      try {
        const response = await request.get<{ meta: { file_key: string; node_id: string } }>(
          `${baseApiUrl}/components/${component.key}`,
          { headers: getHeaders(accessToken) },
        )
        locations.set(id, {
          fileKey: response.data.meta.file_key,
          nodeId: response.data.meta.node_id,
        })
      } catch {
        logger.warn(
          `Couldn't fetch variant options for nested component ${id}; remote component lookup requires Library assets: Read scope.`,
        )
      }
    }
  }

  const definitionsByComponentId = new Map<
    string,
    Record<string, FigmaRestApi.ComponentPropertyDefinition>
  >()
  for (const sourceFileKey of new Set(
    [...locations.values()].map((location) => location.fileKey),
  )) {
    const sourceLocations = [...locations].filter(
      ([, location]) => location.fileKey === sourceFileKey,
    )
    // Load only these main components' schemas, without discovering their own nested instances.
    const definitions = await fetchComponentPropertyDefinitionsBatch(
      baseApiUrl,
      sourceFileKey,
      sourceLocations.map(([, location]) => location.nodeId),
      accessToken,
    )
    for (const [id, location] of sourceLocations) {
      const schema = definitions[location.nodeId]
      if (schema.status === 'ok') definitionsByComponentId.set(id, schema.defs)
    }
  }

  return definitionsByComponentId
}

function propertiesForNestedInstance(
  instance: PropertyNode,
  definitions: Record<string, FigmaRestApi.ComponentPropertyDefinition> = {},
  requestedNames?: Set<string>,
): AvailableProperty[] {
  return Object.entries(instance.componentProperties ?? {}).map(([name, property]) => {
    const normalizedName = normalizePropKey(name)
    const definition = Object.entries(definitions).find(
      ([key, def]) => normalizePropKey(key) === normalizedName && def.type === property.type,
    )?.[1]
    if (
      property.type === FigmaRestApi.ComponentPropertyType.Variant &&
      (!requestedNames ||
        requestedNames.has(normalizePropKey(`${instance.name}.${name}`).toLowerCase())) &&
      !definition?.variantOptions?.length
    ) {
      logger.warn(
        `Couldn't fetch variant options for ${instance.name}.${normalizedName}; use --props to set a value explicitly.`,
      )
    }
    return {
      name: `${instance.name}.${normalizedName}`,
      type: property.type,
      targetLayer: instance.name,
      ...(definition?.variantOptions ? { variantOptions: definition.variantOptions } : {}),
    }
  })
}

/**
 * Parserless templates may compute property names or read them in helper files.
 * Discover the vocabulary from the actual instances; use their main components
 * only for variant options, never for nested defaults or current instance values.
 */
async function fetchNestedProperties(
  baseApiUrl: string,
  fileKey: string,
  schemas: Record<string, NodeSchemaResult>,
  accessToken: string,
  options: NestedPropertyOptions,
): Promise<Record<string, AvailableProperty[]>> {
  const instancesByNodeId: Record<string, PropertyNode[]> = {}
  const components: NonNullable<FetchedNode['components']> = {}
  const variantComponentIds = new Set<string>()
  const requestedNames = options.variantPropertyNames
    ? new Set(options.variantPropertyNames.map((name) => normalizePropKey(name).toLowerCase()))
    : undefined
  for (const [id, schema] of Object.entries(schemas)) {
    if (schema.status === 'error') continue
    const instances = nestedInstances(schema.fetchedNode?.document)
    instancesByNodeId[id] = instances
    Object.assign(components, schema.fetchedNode?.components)
    for (const instance of instances) {
      if (
        instance.componentId &&
        Object.entries(instance.componentProperties ?? {}).some(
          ([name, prop]) =>
            prop.type === FigmaRestApi.ComponentPropertyType.Variant &&
            (!requestedNames ||
              requestedNames.has(normalizePropKey(`${instance.name}.${name}`).toLowerCase())),
        )
      ) {
        variantComponentIds.add(instance.componentId)
      }
    }
  }
  const definitions = await fetchNestedVariantDefinitions(
    baseApiUrl,
    fileKey,
    variantComponentIds,
    components,
    accessToken,
  )
  const result: Record<string, AvailableProperty[]> = {}
  for (const [id, instances] of Object.entries(instancesByNodeId)) {
    result[id] = mergeNestedProperties(
      instances.flatMap((instance) =>
        propertiesForNestedInstance(
          instance,
          definitions.get(instance.componentId ?? ''),
          requestedNames,
        ),
      ),
    )
  }
  return result
}
