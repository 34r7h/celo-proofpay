// Bundles the ProofPay SDK's browser half (client, ens, governed) into one ESM file the handoff miniapp loads with
// await import('./proofpay-sdk.mjs'). viem stays external, served by esm.sh at the version blox/ and demo/ pin.
//   cd sdk && node ../demo/miniapp/build-sdk.mjs
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
// esbuild comes from sdk/node_modules (npm i --no-save esbuild there), so this folder needs no package.json.
const { build } = await import(pathToFileURL(createRequire(new URL('../../sdk/', import.meta.url)).resolve('esbuild')));
const VIEM = 'https://esm.sh/viem@2.58.10';
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
await build({
  stdin: {
    contents: `export { ProofPay, NETWORKS, STATUS, taskIdFor, escrowIdOf, resultHashOf } from './src/client.js';
export { getEnsData, readRegistrationFile, resolveAgentName, preferredToken, dnsEncode, agentRegistrationKey } from './src/ens.js';
export { spendLimiterAbi, limiterTaskId, fundByNameGoverned, spendingOf } from './src/governed.js';`,
    resolveDir: here('../../sdk'), sourcefile: 'miniapp-entry.js',
  },
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', minify: true, legalComments: 'none',
  outfile: here('./proofpay-sdk.mjs'),
  plugins: [{
    name: 'viem-esm-sh',
    setup(b) {
      b.onResolve({ filter: /^viem(\/.*)?$/ }, (a) => ({ path: VIEM + a.path.slice(4), external: true }));
    },
  }],
});
