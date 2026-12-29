/** @type {import('next').NextConfig} */
const nextConfig = {
  basePath: '/inventory',
  images: {
    remotePatterns: [
      { protocol: 'https', hostname: '**' },
    ],
  },
  serverExternalPackages: ['mysql2', 'sharp'],
  experimental: {
    workerThreads: false,
    cpus: 1,
  },
};

export default nextConfig;