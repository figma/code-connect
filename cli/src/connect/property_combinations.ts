import { FigmaRestApi } from './figma_rest_api'
import type { Intrinsic } from './intrinsics'

// Inlined copy of `normalizePropKey` from @figma/code-connect-snippet
// (share/code-connect-snippet/src/figmadoc_utils.ts) — importing that unpublished
// workspace package breaks a locally built/linked CLI. MUST stay in sync so the
// property keys we send line up with the server's `.properties`.
const PROP_ID_PATTERN = /(#[0-9]+:[0-9]+)/g
export function normalizePropKey(key: string): string {
  return key.replace(PROP_ID_PATTERN, '').replace(/\s+/g, ' ').trim()
}

/**
 * A single property value to overlay a node's `.properties`. `name` is normalized
 * (no `#id` suffix) so it matches template references, e.g. `figma.boolean('Has Icon Start')`.
 */
export interface PropertyCombinationValue {
  name: string
  type: FigmaRestApi.ComponentPropertyType
  value: string | boolean
  targetLayer?: string
}

/** One renderable property combination: a label plus the full set of property values to overlay. */
export interface PropertyCombination {
  label: string
  properties: PropertyCombinationValue[]
}

/** The typed vocabulary of a component's properties, attached to failed previews for repair hints. */
export interface AvailableProperty {
  name: string
  type: FigmaRestApi.ComponentPropertyType
  variantOptions?: string[]
  default?: string | boolean
  targetLayer?: string
}

interface PropertyEntry {
  displayName: string
  propertyName: string
  type: FigmaRestApi.ComponentPropertyType
  defaultValue?: string | boolean
  hasDefault: boolean
  variantOptions?: string[]
  targetLayer?: string
}

function entryToCombinationValue(
  entry: PropertyEntry,
  value: string | boolean,
): PropertyCombinationValue {
  return {
    name: entry.propertyName,
    type: entry.type,
    value,
    ...(entry.targetLayer ? { targetLayer: entry.targetLayer } : {}),
  }
}

function componentDefinitionEntries(
  defs: Record<string, FigmaRestApi.ComponentPropertyDefinition>,
): PropertyEntry[] {
  return Object.entries(defs).map(([rawName, def]) => {
    const name = normalizePropKey(rawName)
    return {
      displayName: name,
      propertyName: name,
      type: def.type,
      defaultValue: def.defaultValue,
      hasDefault: true,
      ...(def.variantOptions ? { variantOptions: def.variantOptions } : {}),
    }
  })
}

function extraPropertyEntries(extraProperties: AvailableProperty[] = []): PropertyEntry[] {
  return extraProperties.map((property) => {
    const displayName = normalizePropKey(property.name)
    // Slice the raw prefix before normalizing; layer lookup preserves exact whitespace.
    const propertyName = property.targetLayer
      ? normalizePropKey(property.name.slice(`${property.targetLayer}.`.length))
      : displayName
    return {
      displayName,
      propertyName,
      type: property.type,
      defaultValue: property.default,
      hasDefault: property.default !== undefined,
      ...(property.variantOptions ? { variantOptions: property.variantOptions } : {}),
      ...(property.targetLayer ? { targetLayer: property.targetLayer } : {}),
    }
  })
}

function propertyEntries(
  defs: Record<string, FigmaRestApi.ComponentPropertyDefinition>,
  extraProperties: AvailableProperty[] = [],
): PropertyEntry[] {
  return [...componentDefinitionEntries(defs), ...extraPropertyEntries(extraProperties)]
}

/** The typed, normalized property vocabulary of a component. */
export function toAvailableProperties(
  defs: Record<string, FigmaRestApi.ComponentPropertyDefinition>,
  extraProperties: AvailableProperty[] = [],
): AvailableProperty[] {
  return propertyEntries(defs, extraProperties).map((entry) => ({
    name: entry.displayName,
    type: entry.type,
    ...(entry.variantOptions ? { variantOptions: entry.variantOptions } : {}),
    ...(entry.hasDefault ? { default: entry.defaultValue } : {}),
    ...(entry.targetLayer ? { targetLayer: entry.targetLayer } : {}),
  }))
}

function intrinsicProperty(
  intrinsic: Intrinsic,
): (Pick<AvailableProperty, 'type' | 'variantOptions'> & { figmaPropName: string }) | null {
  switch (intrinsic.kind) {
    case 'string':
      return {
        figmaPropName: intrinsic.args.figmaPropName,
        type: FigmaRestApi.ComponentPropertyType.Text,
      }
    case 'boolean':
      return {
        figmaPropName: intrinsic.args.figmaPropName,
        type: FigmaRestApi.ComponentPropertyType.Boolean,
      }
    case 'enum':
      return {
        figmaPropName: intrinsic.args.figmaPropName,
        type: FigmaRestApi.ComponentPropertyType.Variant,
        variantOptions: Object.keys(intrinsic.args.valueMapping),
      }
    case 'instance':
      return {
        figmaPropName: intrinsic.args.figmaPropName,
        type: FigmaRestApi.ComponentPropertyType.InstanceSwap,
      }
    default:
      return null
  }
}

function isIntrinsic(value: unknown): value is Intrinsic {
  return typeof value === 'object' && value !== null && 'kind' in value && 'args' in value
}

function collectNestedAvailablePropertiesFromIntrinsic(
  intrinsic: unknown,
  out: AvailableProperty[],
  targetLayer?: string,
) {
  if (!isIntrinsic(intrinsic)) return

  if (intrinsic.kind === 'nested-props') {
    for (const childIntrinsic of Object.values(intrinsic.args.props)) {
      collectNestedAvailablePropertiesFromIntrinsic(childIntrinsic, out, intrinsic.args.layer)
    }
    return
  }

  if (targetLayer !== undefined) {
    const property = intrinsicProperty(intrinsic)
    if (property) {
      const name = `${targetLayer}.${normalizePropKey(property.figmaPropName)}`
      out.push({
        name,
        type: property.type,
        ...(property.variantOptions ? { variantOptions: property.variantOptions } : {}),
        targetLayer,
      })
    }
  }

  if ((intrinsic.kind === 'boolean' || intrinsic.kind === 'enum') && intrinsic.args.valueMapping) {
    for (const mappedValue of Object.values(intrinsic.args.valueMapping)) {
      collectNestedAvailablePropertiesFromIntrinsic(mappedValue, out, targetLayer)
    }
  }

  if (intrinsic.kind === 'className') {
    for (const classNamePart of intrinsic.args.className) {
      collectNestedAvailablePropertiesFromIntrinsic(classNamePart, out, targetLayer)
    }
  }
}

export function mergeNestedProperties(properties: AvailableProperty[]): AvailableProperty[] {
  const merged = new Map<string, AvailableProperty>()
  for (const property of properties) {
    const key = `${property.targetLayer}\u0000${property.type}\u0000${property.name.toLowerCase()}`
    const existing = merged.get(key)
    if (!existing) {
      merged.set(key, property)
    } else if (property.variantOptions) {
      existing.variantOptions = [
        ...new Set([...(existing.variantOptions ?? []), ...property.variantOptions]),
      ]
    }
  }
  return [...merged.values()]
}

export function getNestedAvailablePropertiesFromPropMappings(
  propMappings?: Record<string, Intrinsic>,
): AvailableProperty[] {
  const properties: AvailableProperty[] = []
  for (const intrinsic of Object.values(propMappings ?? {})) {
    collectNestedAvailablePropertiesFromIntrinsic(intrinsic, properties)
  }

  return mergeNestedProperties(properties)
}

export function getNestedAvailablePropertiesFromTemplates(
  templates: Array<{ templateData?: { props?: Record<string, Intrinsic> } }>,
): AvailableProperty[] {
  const properties = templates.flatMap((template) =>
    getNestedAvailablePropertiesFromPropMappings(template.templateData?.props),
  )
  return mergeNestedProperties(properties)
}

export interface EnumeratePropertyCombinationsResult {
  propertyCombinations: PropertyCombination[]
  availableProperties: AvailableProperty[]
  /** Set only when an explicit `maxCombinations` cap truncated the full cartesian. */
  truncated: { total: number; cap: number } | null
}

/**
 * Enumerate a component's renderable property combinations from its
 * `componentPropertyDefinitions`: the cartesian product of VARIANT axes
 * (their `variantOptions`) and BOOLEAN axes ({false, true}).
 * TEXT/INSTANCE_SWAP props are held at `defaultValue` in every combination.
 * Uncapped by default; pass `maxCombinations` to bound it.
 */
export function enumeratePropertyCombinations(
  defs: Record<string, FigmaRestApi.ComponentPropertyDefinition>,
  opts: {
    maxCombinations?: number
    extraProperties?: AvailableProperty[]
    includedProperties?: AvailableProperty[]
  } = {},
): EnumeratePropertyCombinationsResult {
  const cap = opts.maxCombinations ?? Infinity
  const entries = propertyEntries(defs, opts.extraProperties)

  const availableProperties = toAvailableProperties(defs, opts.extraProperties)

  // Axes we enumerate (VARIANT, BOOLEAN); everything else is held at its default.
  interface Axis {
    entry: PropertyEntry
    values: (string | boolean)[]
  }
  const axes: Axis[] = []
  const fixed: PropertyCombinationValue[] = []

  for (const entry of entries) {
    if (
      opts.includedProperties !== undefined &&
      !opts.includedProperties.some(
        (property) =>
          property.name === entry.displayName &&
          property.type === entry.type &&
          property.targetLayer === entry.targetLayer,
      )
    ) {
      // Leave unselected nested properties on the actual instance when their default is unknown.
      if (entry.hasDefault) fixed.push(entryToCombinationValue(entry, entry.defaultValue!))
    } else if (entry.type === FigmaRestApi.ComponentPropertyType.Variant) {
      const values =
        entry.variantOptions && entry.variantOptions.length > 0
          ? entry.variantOptions
          : entry.hasDefault
            ? [String(entry.defaultValue)]
            : []
      if (values.length > 0) axes.push({ entry, values })
    } else if (entry.type === FigmaRestApi.ComponentPropertyType.Boolean) {
      axes.push({ entry, values: [false, true] })
    } else if (entry.hasDefault) {
      // TEXT, INSTANCE_SWAP — held at default, present in every combination.
      fixed.push(entryToCombinationValue(entry, entry.defaultValue!))
    }
  }

  const total = axes.reduce((n, axis) => n * axis.values.length, 1)
  const count = Math.min(total, cap)

  // Generate combinations by mixed-radix index decoding so we never materialize
  // more than `cap` combinations, even if the full product is enormous.
  const propertyCombinations: PropertyCombination[] = []
  for (let i = 0; i < count; i++) {
    let rem = i
    const varying: PropertyCombinationValue[] = []
    const labelParts: string[] = []
    for (const axis of axes) {
      const value = axis.values[rem % axis.values.length]
      rem = Math.floor(rem / axis.values.length)
      varying.push(entryToCombinationValue(axis.entry, value))
      labelParts.push(`${axis.entry.displayName}=${value}`)
    }
    propertyCombinations.push({
      label: labelParts.length > 0 ? labelParts.join(', ') : 'default',
      properties: [...varying, ...fixed],
    })
  }

  return {
    propertyCombinations,
    availableProperties,
    truncated: total > cap ? { total, cap } : null,
  }
}

export interface BuildPropertyCombinationResult {
  propertyCombination: PropertyCombination
  availableProperties: AvailableProperty[]
  /** Supplied property names that don't exist on the component. */
  unknown: string[]
  /** Supplied values that aren't valid for their VARIANT property. */
  invalid: Array<{ name: string; value: string; options: string[] }>
  /** Supplied names that match multiple types with no `TYPE:` prefix to disambiguate. */
  ambiguous: Array<{ name: string; types: FigmaRestApi.ComponentPropertyType[] }>
}

/**
 * Build a single property combination from an explicit set of `name=value` pairs
 */
export function buildPropertyCombinationFromProps(
  defs: Record<string, FigmaRestApi.ComponentPropertyDefinition>,
  pairs: Array<{ name: string; value: string; type?: FigmaRestApi.ComponentPropertyType }>,
  extraProperties: AvailableProperty[] = [],
): BuildPropertyCombinationResult {
  // lowercase normalized name -> all defs sharing that name (usually one, but a
  // name can be shared across types — those must stay distinct for `TYPE:` matching).
  const entries = propertyEntries(defs, extraProperties)
  const defsByLower = new Map<string, Array<{ entry: PropertyEntry }>>()
  for (const entry of entries) {
    const lower = entry.displayName.toLowerCase()
    const list = defsByLower.get(lower) ?? []
    list.push({ entry })
    defsByLower.set(lower, list)
  }

  const availableProperties = toAvailableProperties(defs, extraProperties)

  // Seed every property (one entry per def, so same-named/different-type props
  // both appear) at its default so the overlay is complete. Extra properties
  // without known defaults are only written when explicitly supplied.
  const properties: PropertyCombinationValue[] = entries
    .filter((entry) => entry.hasDefault)
    .map((entry) => entryToCombinationValue(entry, entry.defaultValue!))
  const setValue = (entry: PropertyEntry, value: string | boolean) => {
    const existing = properties.find(
      (p) =>
        p.name === entry.propertyName &&
        p.type === entry.type &&
        p.targetLayer === entry.targetLayer,
    )
    if (existing) {
      existing.value = value
    } else {
      properties.push(entryToCombinationValue(entry, value))
    }
  }

  const unknown: string[] = []
  const invalid: Array<{ name: string; value: string; options: string[] }> = []
  const ambiguous: Array<{ name: string; types: FigmaRestApi.ComponentPropertyType[] }> = []
  const applied: Array<{
    name: string
    type: FigmaRestApi.ComponentPropertyType
    value: string | boolean
  }> = []

  for (const { name: rawName, value, type } of pairs) {
    const candidates = defsByLower.get(normalizePropKey(rawName).toLowerCase())
    if (!candidates || candidates.length === 0) {
      unknown.push(type ? `${type}:${rawName}` : rawName)
      continue
    }

    let match: { entry: PropertyEntry } | undefined
    if (type) {
      match = candidates.find((c) => c.entry.type === type)
      if (!match) {
        // A type was given but no property of that type exists under this name.
        unknown.push(`${type}:${rawName}`)
        continue
      }
    } else if (candidates.length > 1) {
      ambiguous.push({
        name: candidates[0].entry.displayName,
        types: candidates.map((c) => c.entry.type),
      })
      continue
    } else {
      match = candidates[0]
    }

    const { entry } = match

    if (entry.type === FigmaRestApi.ComponentPropertyType.Variant && entry.variantOptions?.length) {
      // Case-insensitive match against the real options.
      const option = entry.variantOptions.find((o) => o.toLowerCase() === value.toLowerCase())
      if (!option) {
        invalid.push({ name: entry.displayName, value, options: entry.variantOptions })
        continue
      }
      setValue(entry, option)
      applied.push({ name: entry.displayName, type: entry.type, value: option })
      continue
    }

    const coerced: string | boolean =
      entry.type === FigmaRestApi.ComponentPropertyType.Boolean
        ? /^(true|1|yes|on)$/i.test(value.trim())
        : value
    setValue(entry, coerced)
    applied.push({ name: entry.displayName, type: entry.type, value: coerced })
  }

  // Prefix the type in the label only when a name was applied for more than one
  // type, so the render label stays unambiguous without noise in the common case.
  const nameCounts = new Map<string, number>()
  for (const a of applied) nameCounts.set(a.name, (nameCounts.get(a.name) ?? 0) + 1)
  const label =
    applied.length > 0
      ? applied
          .map(
            (a) => `${(nameCounts.get(a.name) ?? 0) > 1 ? `${a.type}:` : ''}${a.name}=${a.value}`,
          )
          .join(', ')
      : 'default'
  return {
    propertyCombination: { label, properties },
    availableProperties,
    unknown,
    invalid,
    ambiguous,
  }
}
