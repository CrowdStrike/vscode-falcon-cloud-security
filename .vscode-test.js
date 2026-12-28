// .vscode-test.js
const fs = require('fs');
const path = require('path');
const { defineConfig } = require('@vscode/test-cli');

// The test host gets its own user data with http.proxySupport "off", so VS Code doesn't patch Node's networking and
// the proxy tunnelling tests see exactly what the extension sends. Under VS Code's default ("override") they skip,
// because VS Code replaces the agent with its own; "fallback" isn't enough, because it still routes through a proxy
// it finds in the environment (CI sets one).
const userDataDir = path.join(__dirname, '.vscode-test', 'user-data');
const settingsFile = path.join(userDataDir, 'User', 'settings.json');
const settings = JSON.stringify({ 'http.proxySupport': 'off' });
if (!fs.existsSync(settingsFile) || fs.readFileSync(settingsFile, 'utf8') !== settings) {
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, settings);
}

module.exports = defineConfig({
  files: 'out/test/**/*.test.js',
  workspaceFolder: '.',
  extensionDevelopmentPath: '.',
  version: '1.120.0',
  launchArgs: ['--user-data-dir', userDataDir]
});
