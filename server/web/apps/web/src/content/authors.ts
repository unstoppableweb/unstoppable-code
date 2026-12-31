export interface ContentAuthor {
  name: string;
  title: string;
  bio?: string;
  avatar: string;
  url: string;
  sameAs: readonly string[];
}

export const CONTENT_AUTHORS: Readonly<Record<string, ContentAuthor>> = {
  'nick-shatilo': {
    name: 'Nick Shatilo',
    title: 'Software Engineer',
    bio: 'Nick is a software engineer who writes about how he works with coding agents.',
    avatar: '/blog/authors/nick-shatilo.webp',
    url: 'https://github.com/nickshatilo',
    sameAs: ['https://github.com/nickshatilo'],
  },
  'daniil-bondarenko': {
    name: 'Daniil Bondarenko',
    title: 'Product Designer',
    bio: 'Daniil is a product designer at Unstoppable who works on the chat interface, including how replies and the files agents deliver appear in a conversation.',
    avatar: '/blog/authors/daniil-bondarenko.webp',
    url: 'https://github.com/dzzzgnr',
    sameAs: ['https://github.com/dzzzgnr'],
  },
  'aaron-quirk': {
    name: 'Aaron Quirk',
    title: 'CTO',
    bio: 'Aaron is CTO at Unstoppable, where he builds Unstoppable Code and studies how coding agents work on real codebases.',
    avatar: '/blog/authors/aaron-quirk.webp',
    url: 'https://www.linkedin.com/in/aaronquirk',
    sameAs: [
      'https://www.linkedin.com/in/aaronquirk',
      'https://github.com/qrtp',
    ],
  },
  'hassan-ali': {
    name: 'Hassan Ali',
    title: 'Principal Engineer',
    bio: 'Hassan is a Principal Engineer at Unstoppable. He works on the infrastructure behind domain and DNS resolution, and writes up the protocol details most guides skip.',
    avatar: '/blog/authors/hassan-ali.webp',
    url: 'https://www.linkedin.com/in/hassan-ali-6132468a',
    sameAs: ['https://www.linkedin.com/in/hassan-ali-6132468a'],
  },
  'brady-anthony-brumfield': {
    name: 'Brady Anthony-Brumfield',
    title: 'Head of Product',
    bio: 'Brady is Head of Product at Unstoppable. He spends his days working out what developers actually need from coding agents, and cutting the rest.',
    avatar: '/blog/authors/brady-anthony-brumfield.webp',
    url: 'https://www.linkedin.com/in/bradyab',
    sameAs: ['https://www.linkedin.com/in/bradyab'],
  },
  'pepe-millward': {
    name: 'Pepe Millward',
    title: 'Growth',
    bio: 'Pepe works on Growth at Unstoppable, digging into what AI coding tools really cost teams once the free tier runs out.',
    avatar: '/blog/authors/pepe-millward.webp',
    url: 'https://www.linkedin.com/in/pepemv',
    sameAs: ['https://www.linkedin.com/in/pepemv'],
  },
  'tommy-irish': {
    name: 'Tommy Irish',
    title: 'Software Engineer',
    bio: 'Tommy is an engineer at Unstoppable who works on the desktop app, including the Cost, Session breakdown and Subagents panels.',
    avatar: '/blog/authors/tommy-irish.webp',
    url: 'https://github.com/tirish',
    sameAs: ['https://github.com/tirish'],
  },
  'sergii-iurevych': {
    name: 'Sergii Iurevych',
    title: 'Software Engineer',
    bio: 'Sergii is an engineer at Unstoppable who works on Remote Control, including pairing a phone with the desktop app.',
    avatar: '/blog/authors/sergii-iurevych.webp',
    url: 'https://github.com/iurevych',
    sameAs: ['https://github.com/iurevych'],
  },
  'anna-nhan': {
    name: 'Anna Nhan',
    title: 'Contributor',
    avatar: '/blog/authors/anna-nhan.webp',
    url: 'https://github.com/anhan-blip',
    sameAs: ['https://github.com/anhan-blip'],
  },
  'ryan-le': {
    name: 'Ryan Le',
    title: 'Software Engineer',
    bio: 'Ryan is an engineer at Unstoppable who works on starting agent tasks, sending code to chats and repository readiness.',
    avatar: '/blog/authors/ryan-le.webp',
    url: 'https://github.com/sudoryan',
    sameAs: ['https://github.com/sudoryan'],
  },
  'mike-sotnichek': {
    name: 'Mike Sotnichek',
    title: 'Software Engineer',
    bio: 'Mike is an engineer at Unstoppable who works on watchers, workflows and cloud chats.',
    avatar: '/blog/authors/mike-sotnichek.webp',
    url: 'https://github.com/DancingAxolotl',
    sameAs: ['https://github.com/DancingAxolotl'],
  },
  'drew-steadman': {
    name: 'Drew Steadman',
    title: 'Product Support',
    bio: 'Drew is the voice of Unstoppable Support and writes guides to help people get the most out of Unstoppable Code.',
    avatar: '/blog/authors/drew-steadman.webp',
    url: 'https://unstoppable.ai/support',
    sameAs: [],
  },
  'unstoppable-team': {
    name: 'The Unstoppable team',
    title: 'Product team',
    bio: 'The Unstoppable team writes about how Unstoppable features work together. This is a team byline, not an individual; contributing engineers are credited in each article.',
    avatar: '/blog/authors/unstoppable-team.webp',
    url: 'https://unstoppable.ai',
    sameAs: [],
  },
  'michael-campagnolo': {
    name: 'Michael Campagnolo',
    title: 'President',
    bio: 'Mike is President of Unstoppable, focused on helping teams put AI to work.',
    avatar: '/blog/authors/michael-campagnolo.webp',
    url: 'https://unstoppable.ai',
    sameAs: [],
  },
  'mike-standing': {
    name: 'Mike Standing',
    title: 'Unstoppable',
    avatar: '/blog/authors/mike-standing.webp',
    url: 'https://unstoppable.ai',
    sameAs: [],
  },
  'matthew-gould': {
    name: 'Matthew Gould',
    title: 'Founder & CEO',
    bio: 'Matt is the founder and CEO of Unstoppable.',
    avatar: '/blog/authors/matthew-gould.webp',
    url: 'https://www.linkedin.com/in/matthew-gould-7877361/',
    sameAs: ['https://www.linkedin.com/in/matthew-gould-7877361/'],
  },
};
