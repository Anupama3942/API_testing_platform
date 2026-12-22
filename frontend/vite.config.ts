import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  devtools: {
    apply: 'serve',
  },
  plugins: [react()],

  server: {
  host: "127.0.0.1",
  port: 3000,
  strictPort: true,
},

})
