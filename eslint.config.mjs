import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  // Declaration files carry no runtime logic and are checked by tsc; the
  // type-aware parser has no project entry for them.
  { ignores: ['**/dist/**', '**/node_modules/**', 'docs/research/code/**', 'coverage/**', '**/*.d.mts', '**/*.d.ts'] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    files: ['**/*.ts'],
    languageOptions: { parserOptions: { project: ['./tsconfig.eslint.json'], tsconfigRootDir: import.meta.dirname } },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/no-unnecessary-condition': 'error',
      '@typescript-eslint/no-explicit-any': 'error'
    }
  },
  { files: ['**/*.mjs'], ...tseslint.configs.disableTypeChecked },
  { files: ['**/*.mjs'], languageOptions: { globals: { console:'readonly', process:'readonly', URL:'readonly', Buffer:'readonly', setTimeout:'readonly', clearTimeout:'readonly', fetch:'readonly' } } }
);
