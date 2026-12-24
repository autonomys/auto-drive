import { readdirSync } from 'fs';
import securityHeaders from './securityHeaders.js';

// The route folders that appear in a URL as they are, unlike [cid].
const routeSegments = readdirSync(new URL('./src/app', import.meta.url), {
  recursive: true,
  withFileTypes: true,
})
  .filter((entry) => entry.isDirectory() && !entry.name.startsWith('['))
  .map((entry) => entry.name);

/** @type {import('next').NextConfig} */
const nextConfig = {
  env: { ROUTE_SEGMENTS: routeSegments.join(',') },
  async headers() {
    return [
      { source: '/:path*', headers: securityHeaders() },
      // StreamSaver's helper page runs in a hidden frame of the app.
      {
        source: '/streamsaver/:path*',
        headers: securityHeaders(process.env, { framedByApp: true }),
      },
    ];
  },
  webpack: (config) => {
    config.resolve.fallback = {
      ...config.resolve.fallback,
      fs: false,
    };

    // Fix for HeartbeatWorker.js - ensure worker files are treated as modules
    config.module = config.module || {};
    config.module.rules = config.module.rules || [];
    config.module.rules.push({
      test: /HeartbeatWorker\.js$/,
      type: 'javascript/auto',
      use: [
        {
          loader: 'worker-loader',
          options: { filename: 'static/[hash].worker.js' },
        },
      ],
    });

    return config;
  },
};

export default nextConfig;
