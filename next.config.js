/** @type {import('next').NextConfig} */
const nextConfig = {
  // API-only backend — no static pages or image optimization needed
  output: 'standalone',
};

module.exports = nextConfig;
