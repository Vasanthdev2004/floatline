import next from "eslint-config-next";

const config = [
  ...next,
  { ignores: ["out/**", ".next/**", "public/**", ".taste-skill/**", "shots/**"] },
];

export default config;
