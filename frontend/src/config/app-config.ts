import packageJson from "../../package.json";

const currentYear = new Date().getFullYear();

export const APP_CONFIG = {
  name: "Huseynovlar Terminal",
  shortName: "H-Terminal",
  domain: "terminal.huseynovlar.org",
  version: packageJson.version,
  copyright: `© ${currentYear} Haji Huseynov`,
  meta: {
    title: "Huseynovlar Terminal",
    description:
      "Huseynovlar Terminal — торговля, аналитика, портфель, макро, новости и инфраструктура MT5.",
  },
};
