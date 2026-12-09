import { execFile } from 'child_process'
import fs from 'fs'
import { createServer, type Server } from 'http'
import os from 'os'
import path from 'path'
import { createRequire } from 'module'
import { promisify } from 'util'

describe('parserless nested-property preview', () => {
  let projectDir: string
  let server: Server
  let apiUrl: string
  let renderRequests: any[]
  let useRemoteComponent: boolean
  let denyRemoteLookup: boolean
  let remoteLookupCount: number

  beforeEach(async () => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-connect-preview-'))
    renderRequests = []
    useRemoteComponent = false
    denyRemoteLookup = false
    remoteLookupCount = 0
    fs.writeFileSync(
      path.join(projectDir, 'figma.config.json'),
      JSON.stringify({ codeConnect: { parser: 'react', include: ['*.figma.ts'], label: 'React' } }),
    )
    fs.writeFileSync(
      path.join(projectDir, 'Field.figma.ts'),
      `// url=https://figma.com/design/preview?node-id=1-2
import figma from 'figma'
import { readState } from './helper'
const help = figma.selectedInstance.findInstance('Assistive text', { traverseInstances: true })
export default { id: 'Field', example: figma.code\`<Field state="\${readState(help)}" />\` }
`,
    )
    fs.writeFileSync(
      path.join(projectDir, 'helper.ts'),
      `export function readState(instance) {
  return instance.getEnum(['Sta', 'te'].join(''), { Default: 'default', Error: 'error' })
}
`,
    )
    server = createServer(async (req, res) => {
      const url = new URL(req.url!, 'http://localhost')
      res.setHeader('Content-Type', 'application/json')
      if (req.method === 'GET' && url.pathname === '/files/preview/nodes') {
        const nodes = Object.fromEntries(
          url.searchParams
            .get('ids')!
            .split(',')
            .map((id) => [
              id,
              {
                document:
                  id === '1:2'
                    ? {
                        type: 'COMPONENT',
                        name: 'Field',
                        componentPropertyDefinitions: useRemoteComponent
                          ? {}
                          : {
                              Label: { type: 'TEXT', defaultValue: 'Parent' },
                            },
                        children: [
                          {
                            type: 'INSTANCE',
                            name: 'Assistive text',
                            visible: false,
                            componentProperties: { Hidden: { type: 'BOOLEAN', value: true } },
                          },
                          {
                            type: 'FRAME',
                            name: 'Hidden wrapper',
                            visible: false,
                            children: [
                              {
                                type: 'INSTANCE',
                                name: 'Assistive text',
                                componentProperties: { Hidden: { type: 'BOOLEAN', value: true } },
                              },
                            ],
                          },
                          {
                            type: 'FRAME',
                            name: 'Wrapper',
                            children: [
                              {
                                type: 'INSTANCE',
                                name: 'Assistive text',
                                componentId: '2:1',
                                componentProperties: {
                                  State: { type: 'VARIANT', value: 'Default' },
                                  'Visible#2:3': { type: 'BOOLEAN', value: true },
                                  'Label#2:4': { type: 'TEXT', value: 'Keep this instance value' },
                                },
                              },
                              // The override lookup uses the first matching layer in tree order.
                              {
                                type: 'INSTANCE',
                                name: 'Assistive text',
                                componentId: '9:9',
                                componentProperties: {
                                  Wrong: { type: 'BOOLEAN', value: true },
                                },
                              },
                            ],
                          },
                        ],
                      }
                    : id === '2:0'
                      ? {
                          componentPropertyDefinitions: {
                            State: {
                              type: 'VARIANT',
                              defaultValue: 'Default',
                              variantOptions: ['Default', 'Error'],
                            },
                          },
                        }
                      : {},
                components: {
                  '2:1': useRemoteComponent
                    ? { key: 'remote-component', remote: true }
                    : { componentSetId: '2:0', remote: false },
                },
              },
            ]),
        )
        res.end(JSON.stringify({ nodes }))
      } else if (req.method === 'GET' && url.pathname === '/components/remote-component') {
        remoteLookupCount++
        if (denyRemoteLookup) {
          res.statusCode = 403
          res.end('{}')
        } else {
          res.end(JSON.stringify({ meta: { file_key: 'library', node_id: '3:1' } }))
        }
      } else if (req.method === 'GET' && url.pathname === '/files/library/nodes') {
        res.end(
          JSON.stringify({
            nodes: Object.fromEntries(
              url.searchParams
                .get('ids')!
                .split(',')
                .map((id) => [
                  id,
                  {
                    document:
                      id === '3:0'
                        ? {
                            componentPropertyDefinitions: {
                              State: {
                                type: 'VARIANT',
                                defaultValue: 'Default',
                                variantOptions: ['Default', 'Error'],
                              },
                            },
                          }
                        : {},
                    components: { '3:1': { componentSetId: '3:0' } },
                  },
                ]),
            ),
          }),
        )
      } else if (req.method === 'POST' && url.pathname === '/code_connect/preview_snippets') {
        let body = ''
        for await (const chunk of req) body += chunk
        const input = JSON.parse(body)
        renderRequests.push(input)
        res.end(
          JSON.stringify({
            meta: {
              results: (input.renderCombinations?.['1:2'] ?? []).map((combination: any) => ({
                nodeId: '1:2',
                propertyCombinationLabel: combination.label,
                snippet: `<Field state="${
                  combination.properties.find((prop: any) => prop.name === 'State')?.value
                }" />`,
                language: 'jsx',
              })),
            },
          }),
        )
      } else {
        res.statusCode = 404
        res.end('{}')
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    apiUrl = `http://127.0.0.1:${(server.address() as import('net').AddressInfo).port}`
  })

  afterEach(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    )
    fs.rmSync(projectDir, { recursive: true, force: true })
  })

  async function preview(...args: string[]) {
    return promisify(execFile)(
      process.execPath,
      [
        createRequire(__filename).resolve('tsx/cli'),
        path.resolve(__dirname, '../../../cli.ts'),
        'connect',
        'preview',
        'Field.figma.ts',
        '--dir',
        projectDir,
        '--api-url',
        apiUrl,
        '--token',
        'test-token',
        '--skip-update-check',
        '--output',
        'json',
        ...args,
      ],
      {
        env: { ...process.env, CODE_CONNECT_TEST_ALLOW_PARSERS: '0', NO_PROXY: '127.0.0.1' },
      },
    )
  }

  it('discovers real nested properties and sends overrides through the public CLI', async () => {
    const inspected = await preview('--inspect')
    expect(JSON.parse(inspected.stdout)[0].availableProperties).toEqual([
      { name: 'Label', type: 'TEXT', default: 'Parent' },
      {
        name: 'Assistive text.State',
        type: 'VARIANT',
        variantOptions: ['Default', 'Error'],
        targetLayer: 'Assistive text',
      },
      { name: 'Assistive text.Visible', type: 'BOOLEAN', targetLayer: 'Assistive text' },
      { name: 'Assistive text.Label', type: 'TEXT', targetLayer: 'Assistive text' },
    ])
    expect(renderRequests).toHaveLength(0)

    const explicit = await preview('--props', 'Assistive text.State=Error')
    expect(explicit.stderr).not.toContain('Unknown property')
    expect(JSON.parse(explicit.stdout)[0].snippet).toBe('<Field state="Error" />')
    expect(renderRequests[0].renderCombinations['1:2'][0].properties).toEqual([
      { name: 'Label', type: 'TEXT', value: 'Parent' },
      { name: 'State', type: 'VARIANT', value: 'Error', targetLayer: 'Assistive text' },
    ])

    for (const flag of ['--all', '--unique']) {
      const expanded = await preview(flag, 'Assistive text.State')
      expect(JSON.parse(expanded.stdout).map((result: any) => result.snippet)).toEqual([
        '<Field state="Default" />',
        '<Field state="Error" />',
      ])
      expect(
        renderRequests
          .at(-1)
          .renderCombinations['1:2'].map((combination: any) => combination.properties),
      ).toEqual([
        [
          { name: 'State', type: 'VARIANT', value: 'Default', targetLayer: 'Assistive text' },
          { name: 'Label', type: 'TEXT', value: 'Parent' },
        ],
        [
          { name: 'State', type: 'VARIANT', value: 'Error', targetLayer: 'Assistive text' },
          { name: 'Label', type: 'TEXT', value: 'Parent' },
        ],
      ])
    }
  }, 40000)

  it('varies a remote nested component even when the parent has no properties', async () => {
    useRemoteComponent = true
    const inspected = await preview('--inspect')
    expect(
      JSON.parse(inspected.stdout)[0].availableProperties.map((property: any) => property.name),
    ).toEqual(['Assistive text.State', 'Assistive text.Visible', 'Assistive text.Label'])
    const expanded = await preview('--all', 'Assistive text.State')
    expect(expanded.stderr).not.toContain("Couldn't fetch")
    expect(JSON.parse(expanded.stdout).map((result: any) => result.snippet)).toEqual([
      '<Field state="Default" />',
      '<Field state="Error" />',
    ])
  })

  it('rejects an unavailable variant axis while allowing an unrelated Boolean axis', async () => {
    useRemoteComponent = true
    denyRemoteLookup = true
    await expect(preview('--all', 'Assistive text.State')).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('variant options are unavailable'),
    })
    expect(renderRequests).toHaveLength(0)
    expect(remoteLookupCount).toBe(1)

    await preview('--all', 'Assistive text.Visible')
    expect(remoteLookupCount).toBe(1)
    expect(
      renderRequests[0].renderCombinations['1:2'].map((combination: any) => combination.properties),
    ).toEqual([
      [{ name: 'Visible', type: 'BOOLEAN', value: false, targetLayer: 'Assistive text' }],
      [{ name: 'Visible', type: 'BOOLEAN', value: true, targetLayer: 'Assistive text' }],
    ])
  })
})
