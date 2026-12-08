import { FlatCompat } from "@eslint/eslintrc";

const compat = new FlatCompat({ baseDirectory: import.meta.dirname });

export default [
  { ignores: [".next/**", ".next-dev/**", "server/dist/**", "next-env.d.ts"] },
  ...compat.extends("next/core-web-vitals"),
];
