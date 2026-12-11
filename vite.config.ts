import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { thirdPartyLicensesPlugin } from './scripts/third-party-licenses.mjs'
import { cloudflareBeaconPlugin } from './scripts/cloudflare-beacon.mjs'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss(), thirdPartyLicensesPlugin(), cloudflareBeaconPlugin()],
  base: '/mib-browser/',
})
