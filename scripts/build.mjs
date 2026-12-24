import { main } from '@ai-ecoverse/slicc-runtime/bundle';

process.exitCode = main([
  'src/page.js',
  'dist/page.js',
  'src/launcher.js',
  'dist/linux.mjs',
  'src/files.js',
  'dist/files.mjs',
]);
