import DefaultTheme from 'vitepress/theme-without-fonts'
import { h, onMounted } from 'vue'
// Internal to VitePress: the sidebar is read from this ref. scripts/check-sidebar.mjs guards the result.
import { siteDataRef } from 'vitepress/dist/client/app/data.js'
import VersionSwitcher from './VersionSwitcher.vue'
import '@fontsource/ibm-plex-sans/latin-400.css'
import '@fontsource/ibm-plex-sans/latin-400-italic.css'
import '@fontsource/ibm-plex-sans/latin-500.css'
import '@fontsource/ibm-plex-sans/latin-600.css'
import '@fontsource/ibm-plex-sans/latin-700.css'
import '@fontsource/ibm-plex-mono/latin-400.css'
import '@fontsource/ibm-plex-mono/latin-500.css'
import './custom.css'
import './brand.css'

export default {
  extends: DefaultTheme,
  // The served page lists the pages alone; every page's sections join them here.
  setup() {
    onMounted(() => {
      const site = siteDataRef.value
      const sections = site.themeConfig.sidebarSections
      if (sections) siteDataRef.value = { ...site, themeConfig: { ...site.themeConfig, sidebar: sections } }
    })
  },
  Layout: () => h(DefaultTheme.Layout, null, {
    'sidebar-nav-before': () => h(VersionSwitcher),
  }),
}
