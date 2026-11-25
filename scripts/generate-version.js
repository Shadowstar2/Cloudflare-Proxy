const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const versionPath = path.join(__dirname, '..', 'src', 'version.ts');
const deployId = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
const content = `// Auto-generated during build
export const BUILD_DEPLOY_ID = "${deployId}";
`;

fs.writeFileSync(versionPath, content, 'utf-8');
console.log(`Generated deploy ID: ${deployId}`);
