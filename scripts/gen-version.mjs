// Gera src/shared/version.ts com um número de versão único por publicação.
// A app e o servidor usam o mesmo número, por isso a app sabe quando há versão nova.
import { readFileSync, writeFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const mode = process.argv[2] ?? "build";
const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
const version = mode === "dev" ? `${pkg.version}-dev` : `${pkg.version}+${stamp}`;
writeFileSync(
  new URL("../src/shared/version.ts", import.meta.url),
  `// Ficheiro gerado por scripts/gen-version.mjs. Não editar.\nexport const APP_VERSION = ${JSON.stringify(version)};\nexport const BUILT_AT = ${JSON.stringify(new Date().toISOString())};\n`,
);
console.log(`versão ${version}`);
