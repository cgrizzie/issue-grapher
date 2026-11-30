// Copies the cytoscape browser bundle into media/ so the webview can load it locally
// (webviews cannot reach node_modules, and a CDN would break offline use and CSP).
const fs = require('fs');
const path = require('path');

const src = require.resolve('cytoscape/dist/cytoscape.min.js');
const dest = path.join(__dirname, '..', 'media', 'cytoscape.min.js');
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.copyFileSync(src, dest);
console.log(`copied ${path.relative(process.cwd(), src)} -> ${path.relative(process.cwd(), dest)}`);
