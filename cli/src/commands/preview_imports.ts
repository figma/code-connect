import ts from 'typescript'

/** Remove shared parent/child bindings without reordering imports or changing other languages. */
export function deduplicatePreviewImports(imports: string[]): string[] {
  const bindings = new Map<ts.Node, { key: string; typeOnly: boolean }>()
  const valueBindings = new Set<string>()
  const sources = [...new Set(imports)].map((text) => {
    const source = ts.createSourceFile('imports.ts', text, ts.ScriptTarget.Latest, true)
    const declarations = source.statements.filter(ts.isImportDeclaration)
    // Swift, Kotlin, and other template languages also supply import strings.
    if (
      declarations.length !== source.statements.length ||
      declarations.some((declaration) => !ts.isStringLiteral(declaration.moduleSpecifier))
    ) {
      return { text, source, declarations: undefined }
    }

    for (const declaration of declarations) {
      const clause = declaration.importClause
      if (!clause) continue
      const record = (node: ts.Node, imported: string, local: string, typeOnly: boolean) => {
        const key = JSON.stringify([
          (declaration.moduleSpecifier as ts.StringLiteral).text,
          declaration.attributes?.getText(source),
          imported,
          local,
        ])
        bindings.set(node, { key, typeOnly })
        if (!typeOnly) valueBindings.add(key)
      }
      if (clause.name) record(clause.name, 'default', clause.name.text, clause.isTypeOnly)
      const named = clause.namedBindings
      if (named && ts.isNamespaceImport(named)) {
        record(named, '*', named.name.text, clause.isTypeOnly)
      } else if (named) {
        for (const specifier of named.elements) {
          record(
            specifier,
            (specifier.propertyName ?? specifier.name).text,
            specifier.name.text,
            clause.isTypeOnly || specifier.isTypeOnly,
          )
        }
      }
    }
    return { text, source, declarations }
  })

  const seen = new Set<string>()
  const keep = (node: ts.Node) => {
    const { key, typeOnly } = bindings.get(node)!
    // A value import also provides the type, regardless of which template supplied it first.
    if ((typeOnly && valueBindings.has(key)) || seen.has(key)) return false
    seen.add(key)
    return true
  }
  const printer = ts.createPrinter()
  return sources.flatMap(({ text, source, declarations }) => {
    if (!declarations) return [text]
    let changed = false
    const updated = declarations.flatMap((declaration) => {
      const clause = declaration.importClause
      if (!clause) return [declaration]
      const name = clause.name && keep(clause.name) ? clause.name : undefined
      const named = clause.namedBindings
      let namedBindings = named
      if (named && ts.isNamedImports(named)) {
        const remaining = named.elements.filter(keep)
        if (remaining.length !== named.elements.length) {
          namedBindings = remaining.length
            ? ts.factory.updateNamedImports(named, remaining)
            : undefined
        }
      } else if (named && !keep(named)) {
        namedBindings = undefined
      }
      if (name === clause.name && namedBindings === named) return [declaration]
      changed = true
      if (!name && !namedBindings) return []
      return [
        ts.factory.updateImportDeclaration(
          declaration,
          declaration.modifiers,
          ts.factory.updateImportClause(clause, clause.isTypeOnly, name, namedBindings),
          declaration.moduleSpecifier,
          declaration.attributes,
        ),
      ]
    })
    return changed
      ? updated.map((declaration) =>
          printer.printNode(ts.EmitHint.Unspecified, declaration, source),
        )
      : [text]
  })
}
