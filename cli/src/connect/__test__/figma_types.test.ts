import fs from 'fs'
import os from 'os'
import path from 'path'
import ts from 'typescript'

describe('template type declarations', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-connect-types-'))
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  function typecheck(entry: string, source: string, options: ts.CompilerOptions = {}): string[] {
    const templatePath = path.join(tempDir, 'Example.figma.ts')
    fs.writeFileSync(templatePath, source)

    const program = ts.createProgram(
      [path.resolve(__dirname, `../../../${entry}.d.ts`), templatePath],
      {
        target: ts.ScriptTarget.ES2019,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        esModuleInterop: true,
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        types: [],
        ...options,
      },
    )
    return ts
      .getPreEmitDiagnostics(program)
      .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
  }

  describe.each(['figma-types', 'figma-types-no-require'])('%s', (entry) => {
    it('typechecks default and named type imports with library checks enabled', () => {
      expect(
        typecheck(
          entry,
          `import figma from 'figma'
import type { InstanceHandle } from 'figma'

const instance: InstanceHandle = figma.selectedInstance
export default { example: figma.code\`<button>\${instance.name}</button>\` }

// @ts-expect-error Invalid API calls must still be rejected.
figma.notAnApi()
`,
        ),
      ).toEqual([])
    })

    it('preserves CommonJS imports', () => {
      expect(
        typecheck(
          entry,
          `import figma = require('figma')
import type { InstanceHandle } from 'figma'

const instance: InstanceHandle = figma.selectedInstance
figma.code\`<button>\${instance.name}</button>\`

// @ts-expect-error Invalid API calls must still be rejected.
figma.notAnApi()
`,
          {
            module: ts.ModuleKind.Node16,
            moduleResolution: ts.ModuleResolutionKind.Node16,
          },
        ),
      ).toEqual([])
    })
  })

  it('preserves the typed global require shim in figma-types', () => {
    expect(
      typecheck(
        'figma-types',
        `const figma = require('figma')
figma.code\`<button>\${figma.selectedInstance.name}</button>\`

// @ts-expect-error The figma-specific require overload must remain typed.
figma.notAnApi()
export {}
`,
      ),
    ).toEqual([])
  })
})
