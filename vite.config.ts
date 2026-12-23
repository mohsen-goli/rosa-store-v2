import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// https://vite.dev/config/
export default defineConfig(async ({ mode }) => {
  const plugins = [react(), tailwindcss()];
  try {
    // Optional, developer-local plugin. The file is intentionally not committed,
    // so the import only succeeds on machines that provide it.
    // @ts-expect-error -- module is resolved at runtime on those machines only
    const m = await import('./.vite-source-tags.js');
    plugins.push(m.sourceTags());
  } catch {
    // Plugin absent: nothing to add.
  }

  const env = loadEnv(mode, process.cwd(), ['VITE_', 'NEXT_PUBLIC_']);
  const processEnvDefines: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    processEnvDefines[`process.env.${key}`] = JSON.stringify(value);
  }

  return {
    plugins,
    envPrefix: ['VITE_', 'NEXT_PUBLIC_'],
    define: processEnvDefines,
    build: {
      rollupOptions: {
        output: {
          manualChunks(id: string) {
            if (!id.includes('node_modules')) return;
            if (id.includes('/react-dom/') || id.includes('/react/')) return 'react-vendor';
            if (id.includes('/react-router/')) return 'router-vendor';
            if (id.includes('/@supabase/')) return 'supabase-vendor';
            if (id.includes('/framer-motion/')) return 'motion-vendor';
            if (id.includes('/lucide-react/')) return 'icons-vendor';
          },
        },
      },
    },
  };
})
