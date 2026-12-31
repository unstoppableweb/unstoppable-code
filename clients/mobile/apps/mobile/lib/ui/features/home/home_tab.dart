enum HomeTab {
  activity,
  usage,
  decisions,
  artifacts,
  members,
  advisor,
  account,
  chat,
}

const List<HomeTab> contextHomeTabs = [HomeTab.activity, HomeTab.usage];

const List<HomeTab> accountHomeTabs = [HomeTab.decisions, HomeTab.artifacts];

const List<HomeTab> settingsHomeTabs = [HomeTab.members];

const List<HomeTab> organizationHomeTabs = [
  HomeTab.advisor,
  HomeTab.activity,
  HomeTab.usage,
  HomeTab.account,
  HomeTab.members,
  HomeTab.chat,
];

const List<HomeTab> personalHomeTabs = [
  HomeTab.advisor,
  HomeTab.activity,
  HomeTab.account,
  HomeTab.members,
  HomeTab.chat,
];

const List<HomeTab> noOrganizationHomeTabs = [
  HomeTab.advisor,
  HomeTab.account,
  HomeTab.members,
  HomeTab.chat,
];

const List<HomeTab> guestHomeTabs = [HomeTab.account];
