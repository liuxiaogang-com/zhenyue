import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import autoprefixer from 'autoprefixer'
export default defineConfig({
  plugins: [react()],
  css: {postcss:{plugins:[autoprefixer()]}},
  server: {proxy:{'/open-source':'http://127.0.0.1:3278','/api':{target:'http://127.0.0.1:3278',changeOrigin:false}}},
  build:{
    license:{fileName:'open-source/dependencies.txt'},
    target:['chrome115','edge115','safari16.4','firefox115'],
    rollupOptions:{output:{manualChunks:{react:['react','react-dom/client']}}}
  }
})
