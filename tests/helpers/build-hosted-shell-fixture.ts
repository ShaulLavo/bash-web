import { build, type BuildOptions, type Plugin } from "esbuild";

// The fixture bundle can run from a Blob URL. Its host serves the verified guest
// at a fixed route, so the bundle needs no path relative to the module URL.
const hostedGuest: Plugin = {
  name: "hosted-shell-guest",
  setup(builder) {
    builder.onResolve({ filter: /^bash-web\/guest$/ }, () => ({
      path: "shell-guest",
      namespace: "hosted-shell-guest",
    }));
    builder.onLoad({ filter: /.*/, namespace: "hosted-shell-guest" }, async () => {
      const { shellGuest } = await import("bash-web/guest");
      const hosted = { ...shellGuest, url: "/programs/shell-engine.wasm" };
      return { contents: `export const shellGuest = ${JSON.stringify(hosted)};` };
    });
  },
};

export function buildHostedShellFixture(options: BuildOptions & { write: false }) {
  return build({ ...options, plugins: (options.plugins ?? []).concat(hostedGuest) });
}
