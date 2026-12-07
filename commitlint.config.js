// Commit messages must follow Conventional Commits 1.0.0 (https://www.conventionalcommits.org/)
// and be written in English. Enforced locally by the husky commit-msg hook and on every pull request by CI.
// See CONTRIBUTING.md.

// CJK ideographs, kana, hangul and full-width punctuation.
const CJK_RE = /[　-〿぀-ヿ㐀-䶿一-鿿가-힯＀-￯]/u;

export default {
  extends: ["@commitlint/config-conventional"],
  plugins: [
    {
      rules: {
        "english-only": ({ raw }) => [!CJK_RE.test(raw ?? ""), "commit messages must be written in English"],
      },
    },
  ],
  rules: {
    "english-only": [2, "always"],
    "header-max-length": [2, "always", 100],
    "subject-case": [2, "never", ["sentence-case", "start-case", "pascal-case", "upper-case"]],
  },
};
