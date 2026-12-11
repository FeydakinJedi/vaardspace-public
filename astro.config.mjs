// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

// TEMPLATE: set `site` to your custom domain, and `title` to your wiki's name.
export default defineConfig({
	site: 'https://vaardspace-wiki.akashic-records.space',
	integrations: [
		starlight({
			title: 'Vaardspace Wiki',
			// No `sidebar` key: Starlight builds the sidebar automatically from the docs folders.
		}),
	],
});
