// Stands in for the gcloud CLI in tests. FAKE_GCLOUD_MODE: ok (default), blocked, or hang.
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const dir = process.env.CLOUDSDK_CONFIG;
if (args.includes('--version')) {
  console.log('Google Cloud SDK 999.0.0\nbq 2.1.0');
  process.exit(0);
}
fs.writeFileSync(path.join(dir, 'last_args.json'), JSON.stringify({ args, clientFileExists: args.some((a) => a.startsWith('--client-id-file=') && fs.existsSync(a.slice(17).replace(/"/g, ''))) }));
const mode = process.env.FAKE_GCLOUD_MODE || 'ok';
console.error('Your browser has been opened to visit:\n\n    https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=fake\n');
if (mode === 'hang') {
  setTimeout(() => process.exit(0), 60_000);
} else if (mode === 'blocked') {
  console.error('ERROR: (gcloud.auth.application-default.login) access_denied: This app is blocked');
  process.exit(1);
} else if (mode === 'scopes') {
  console.error(
    'ERROR: (gcloud.auth.application-default.login) Invalid value for [--scopes]: https://www.googleapis.com/auth/cloud-platform scope is required but not requested.',
  );
  process.exit(1);
} else {
  const file = path.join(dir, 'application_default_credentials.json');
  fs.writeFileSync(
    file,
    JSON.stringify({ type: 'authorized_user', client_id: 'cli-id', client_secret: 'cli-secret', refresh_token: 'refresh-from-cli', quota_project_id: 'cli-quota-1' }),
  );
  console.error(`\nCredentials saved to file: [${file}]\n`);
  process.exit(0);
}
