import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
  },
  {
    // Context/store modules export hooks next to their providers by design;
    // fast-refresh friendliness is not worth splitting every context file.
    files: ['**/*Context.tsx', 'src/store.ts'],
    rules: {
      'react-refresh/only-export-components': 'off',
    },
  },
  {
    // State synced from props/route params inside effects is an intentional
    // pattern in this codebase (filter resets, catalog hydration).
    files: ['**/*.{ts,tsx}'],
    rules: {
      'react-hooks/set-state-in-effect': 'warn',
    },
  },
])
