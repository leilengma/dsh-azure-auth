import {build} from 'esbuild';

await build({
  entryPoints: ['src/client.ts'],
  outfile: 'lib/client.js',
  platform: 'browser',
  target: 'es2022',
  format: 'cjs',
  bundle: true,
  external: ['react'],
  // Harness supplies React and evaluates the plugin within this module factory.
  banner: {js: `window.__ModuleLoader__.load({
  id: 'dsh-azure-auth',
  factory(require) {
    const module = {exports: {}};`},
  footer: {js: `    return module.exports;
  }
});`},
});
