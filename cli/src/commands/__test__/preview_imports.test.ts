import { SourceTextModule } from 'vm'
import { deduplicatePreviewImports } from '../preview_imports'

describe('deduplicatePreviewImports', () => {
  it('removes overlapping bindings while retaining aliases, other modules, and import order', () => {
    const imports = [
      'import "./setup"',
      'import UI, { Box as Container } from "ui"',
      'import * as Icons from "icons"',
      'import UI, { Box as Container, Box, Text } from "ui"',
      'import { default as UI, Text as Label } from "ui"',
      "import * as Icons from 'icons'",
      'import * as OtherIcons from "icons"',
      'import { Text as OtherText } from "other-ui"',
    ]
    const result = deduplicatePreviewImports(imports)

    expect(result).toEqual([
      'import "./setup"',
      'import UI, { Box as Container } from "ui"',
      'import * as Icons from "icons"',
      'import { Box, Text } from "ui";',
      'import { Text as Label } from "ui";',
      'import * as OtherIcons from "icons"',
      'import { Text as OtherText } from "other-ui"',
    ])
    expect(() => new SourceTextModule(result.join('\n'))).not.toThrow()
  })

  it.each([false, true])(
    'keeps value imports and distinct type aliases (type first: %s)',
    (typeFirst) => {
      const typeImport = 'import type { Box, Box as BoxType, Props } from "ui"'
      const valueImport = 'import { Box } from "ui"'
      const imports = typeFirst ? [typeImport, valueImport] : [valueImport, typeImport]
      const typeResult = 'import type { Box as BoxType, Props } from "ui";'

      expect(deduplicatePreviewImports(imports)).toEqual(
        typeFirst ? [typeResult, valueImport] : [valueImport, typeResult],
      )
    },
  )

  it('deduplicates inline type imports without dropping distinct bindings', () => {
    expect(
      deduplicatePreviewImports([
        'import { type Props, Box } from "ui"',
        'import type { Props, ExtraProps } from "ui"',
      ]),
    ).toEqual(['import { type Props, Box } from "ui"', 'import type { ExtraProps } from "ui";'])
  })

  it.each([
    ['import SwiftUI', 'import UIKit'],
    ['import androidx.compose.material.Text', 'import androidx.compose.material.Button'],
    ['import {'],
  ])('leaves native and malformed imports unchanged: %s', (...imports) => {
    expect(deduplicatePreviewImports(imports)).toEqual(imports)
  })
})
