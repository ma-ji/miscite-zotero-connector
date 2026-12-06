// @ts-check Let TS check this config file

import zotero from "@zotero-plugin/eslint-config";

export default zotero({
  overrides: [
    {
      files: ["tests/**/*.{ts,mjs}"],
      languageOptions: {
        globals: {
          console: "readonly",
          process: "readonly",
          globalThis: "readonly",
          URL: "readonly",
          TextEncoder: "readonly",
          TextDecoder: "readonly",
          Uint8Array: "readonly",
          ArrayBuffer: "readonly",
          setTimeout: "readonly",
        },
      },
      rules: {
        // Unit tests use Node's built-in node:test runner rather than Mocha
        "mocha/max-top-level-suites": "off",
        "mocha/no-exclusive-tests": "off",
        "mocha/no-hooks-for-single-case": "off",
        "mocha/no-identical-title": "off",
        "mocha/no-mocha-arrows": "off",
        "mocha/no-pending-tests": "off",
        "mocha/no-setup-in-describe": "off",
        "mocha/no-sibling-hooks": "off",
        "mocha/no-skipped-tests": "off",
        "mocha/no-top-level-hooks": "off",
      },
    },
  ],
});
