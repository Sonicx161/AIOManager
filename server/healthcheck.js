import http from 'http';

// Probe loopback when HOST is unset or a wildcard bind, otherwise the address the
// server actually listens on (a LAN or specific interface address).
const bindHost = String(process.env.HOST || '').trim();
const isWildcard = bindHost === '' || bindHost === '0.0.0.0' || bindHost === '::' || bindHost === '[::]';

const options = {
    host: isWildcard ? '127.0.0.1' : bindHost,
    port: process.env.PORT || 1610,
    path: '/api/health',
    timeout: 2000
};

const request = http.request(options, (res) => {
    console.log(`STATUS: ${res.statusCode}`);
    res.resume();
    process.exit(res.statusCode === 200 ? 0 : 1);
});

request.on('timeout', () => {
    console.error('ERROR: healthcheck timed out');
    request.destroy();
    process.exit(1);
});

request.on('error', (err) => {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
});

request.end();
