import type { ImageMetadata } from 'astro';
import burnrate from '../assets/projects/burnrate.jpg';
import coffee from '../assets/projects/coffee.jpg';
import colorwizard from '../assets/projects/colorwizard.jpg';
import fieldwork from '../assets/projects/fieldwork.png';
import magpie from '../assets/projects/magpie.jpg';
import tarot from '../assets/projects/tarot.jpg';
import vcr from '../assets/projects/vcr.jpg';
import videoStore from '../assets/projects/video-store.jpg';

/*
 * The Tools section on the homepage, in display order.
 *
 * To add a project, drop a picture in src/assets/projects/ (it is shown
 * cropped to 16:10) and add one entry here, newest work near the top.
 *   image: opens full size when clicked
 *   film:  optional Vimeo video; clicking the picture plays it instead
 */
export interface Project {
	name: string;
	spec: string;
	description: string;
	links: { label: string; href: string }[];
	image: { src: ImageMetadata; alt: string };
	film?: { vimeoId: string; aspect: 'landscape' | 'vertical' };
}

export const projects: Project[] = [
	{
		name: 'Burnrate',
		spec: 'Rust, Tauri',
		description:
			'Menu bar tracker for paid AI subscriptions. Watches every reset window and tells you which one to use next, before the quota expires.',
		image: {
			src: burnrate,
			alt: 'Burnrate window showing time and quota left on Claude, Codex and Antigravity, beside a terminal splitting four hours between them.',
		},
		links: [{ label: 'GitHub', href: 'https://github.com/coltonbatts/burnrate' }],
	},
	{
		name: 'Video Store',
		spec: 'React, TypeScript',
		description:
			'AI video studio built around the way an editor works. Render takes on your own Mac, play two on the same clock, and keep the one that cuts.',
		image: {
			src: videoStore,
			alt: 'Two AI video takes compared side by side: a woman in black holding a burning rose in front of a paper moon.',
		},
		links: [{ label: 'GitHub', href: 'https://github.com/coltonbatts/VIDEO_STORE' }],
	},
	{
		name: 'ColorWizard',
		spec: 'Web, macOS',
		description:
			'Spectral color instrument translating any reference pixel into physical oil-paint recipes and DMC thread matches via Kubelka–Munk optics.',
		image: {
			src: colorwizard,
			alt: 'ColorWizard start screen with a painting of a many-eyed wizard holding a candle.',
		},
		links: [
			{ label: 'Launch', href: 'https://colorwizard.app/' },
			{ label: 'GitHub', href: 'https://github.com/coltonbatts/colorwizard' },
		],
	},
	{
		name: 'FIELDWORK',
		spec: 'WebGL, Three.js',
		description:
			'Real-time visual instrument that turns a webcam, a photograph or pure math into line-drawn terrain, with stills exported at up to 4096 pixels.',
		image: {
			src: fieldwork,
			alt: 'White contour lines on black rising into a flat-topped ridge.',
		},
		links: [{ label: 'GitHub', href: 'https://github.com/coltonbatts/FIELDWORK' }],
	},
	{
		name: 'Magpie’s Tarot',
		spec: 'React, TypeScript',
		description:
			'Tarot table built around the Pamela Colman Smith deck. Turn a daily card, deal a full spread, or read the cards from your own deck.',
		image: {
			src: tarot,
			alt: 'Three face-down tarot cards beside a magpie and the words “Think of a question, then turn a card.”',
		},
		links: [
			{ label: 'Launch', href: 'https://magpietarot.vercel.app/' },
			{ label: 'GitHub', href: 'https://github.com/coltonbatts/TAROT' },
		],
	},
	{
		name: 'Capture This Coffee',
		spec: 'Web application',
		description:
			'Live crew intake and barista batching workflow built for high-tempo commercial production sets.',
		image: {
			src: coffee,
			alt: 'Capture This Coffee start screen with a large yellow smiley face.',
		},
		links: [{ label: 'Live', href: 'https://coffee.capturethis.com' }],
	},
	{
		name: 'MagpieApp',
		spec: 'Tauri, Rust',
		description:
			'Offline embroidery engine that transforms photographs into thread-matched hand-embroidery blueprints for studio production.',
		image: {
			src: magpie,
			alt: 'A photograph of a figure in violet smoke placed inside an embroidery hoop in MagpieApp.',
		},
		links: [{ label: 'GitHub', href: 'https://github.com/coltonbatts/MagpieApp' }],
	},
	{
		name: 'VCR',
		spec: 'Rust, Metal',
		description:
			'Headless motion renderer for Apple Silicon. Declarative YAML scenes rendered directly to ProRes 4444 with straight alpha.',
		image: {
			src: vcr,
			alt: 'Frame from the VCR trailer: the words “for decades” in pixel type over dandelions and chrome rings.',
		},
		film: { vimeoId: '1166117135', aspect: 'vertical' },
		links: [{ label: 'GitHub', href: 'https://github.com/coltonbatts/VCR' }],
	},
];
