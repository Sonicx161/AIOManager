import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from '@typescript-eslint/eslint-plugin'
import tsParser from '@typescript-eslint/parser'

const tsFiles = ['**/*.ts', '**/*.tsx']

export default [
  {
    // The old `eslint . --ext ts,tsx` only ever linted TypeScript. ESLint 10
    // lints JS by default, so keep the same file scope explicitly.
    ignores: ['dist/**', '.source/**', '**/*.js', '**/*.mjs', '**/*.cjs', '**/*.jsx'],
  },
  {
    ...js.configs.recommended,
    files: tsFiles,
  },
  // typescript-eslint's flat recommended config: base parser/plugin, the
  // eslint-recommended overrides, then the recommended rule set.
  ...tseslint.configs['flat/recommended'].map((config) =>
    config.files ? config : { ...config, files: tsFiles },
  ),
  {
    files: tsFiles,
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2020,
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
      globals: { ...globals.browser },
    },
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      // ESLint 8 -> 10 recommended-set delta. Keep the coverage this repo
      // actually had instead of silently gaining or losing rules mid-migration.
      'no-constant-binary-expression': 'off',
      'no-empty-static-block': 'off',
      'no-new-native-nonconstructor': 'off',
      'no-unassigned-vars': 'off',
      'no-unused-private-class-members': 'off',
      'no-useless-assignment': 'off',
      'preserve-caught-error': 'off',
      'no-extra-semi': 'error',
      'no-inner-declarations': 'error',
      'no-mixed-spaces-and-tabs': 'error',
      'no-new-symbol': 'error',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', caughtErrors: 'none', varsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'warn',
      'no-empty': ['error', { allowEmptyCatch: true }],
      // Preserve the previous react-hooks v4 recommended coverage exactly:
      // only these two rules, none of the newer optional React Compiler rules.
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      // ui/dialog and ui/dropdown-menu are our own components, not Radix: these props type-check
      // as DOM attributes or spread through, but nothing ever calls them.
      'no-restricted-syntax': ['error', {
        selector: 'JSXOpeningElement[name.name=/^(Dialog|DialogContent|DialogHeader|DialogFooter|DialogTitle|DialogDescription|DropdownMenu|DropdownMenuTrigger|DropdownMenuContent|DropdownMenuItem|DropdownMenuSeparator)$/] > JSXAttribute[name.name=/^(onSelect|onOpenAutoFocus|onCloseAutoFocus|onEscapeKeyDown|onPointerDownOutside|onInteractOutside|onFocusOutside|forceMount|modal|defaultOpen|onValueChange|onCheckedChange)$/]',
        message: 'Radix-only prop on a custom ui primitive: it is never called. Use onClick / onOpenChange, or add real support to the component.',
      }],
    },
  },
  {
    // These modules own platform-neutral labels and sync copy. Never turn an
    // unknown platform into Stremio: resolve the rule's bound connection, use
    // the explicit legacy-root case, or keep the copy neutral.
    files: ['src/lib/account-status.ts', 'src/lib/failover-overview.ts', 'src/lib/sync-error-copy.ts', 'src/lib/sync/pending-summary.ts'],
    rules: {
      'no-restricted-syntax': ['error',
        {
          selector: "LogicalExpression[operator=/^(\\|\\||\\?\\?)$/] > Literal.right[value=/^stremio$/i]",
          message: 'Do not default an unknown platform to Stremio: resolve the bound connection or keep the copy neutral.',
        },
        {
          selector: "AssignmentPattern > Literal.right[value=/^stremio$/i]",
          message: 'Do not default a missing platform to Stremio: resolve the bound connection or keep the copy neutral.',
        },
      ],
    },
  },
]
