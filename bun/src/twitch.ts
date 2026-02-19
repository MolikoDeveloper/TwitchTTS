import { IrcClient, type Options } from "@molikodev/twitchts";

interface TwitchListenerOptions {
  onCommand: (text: string, username?: string) => void;
}

function getRequired(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

function getAnonymousIdentity(): { username: string; token: string } {
  const suffix = Math.floor(Math.random() * 90000) + 10000;
  return {
    username: `justinfan${suffix}`,
    token: "SCHMOOPIIE",
  };
}

export function startTwitchListener(options: TwitchListenerOptions): void {
  const channels = getRequired("TWITCH_CHANNELS")
    .split(",")
    .map((channel) => channel.trim())
    .filter(Boolean);

  const hasUserAuth = Boolean(process.env.TWITCH_USERNAME && process.env.TWITCH_TOKEN);
  const anonymous = getAnonymousIdentity();
  const username = hasUserAuth ? process.env.TWITCH_USERNAME! : anonymous.username;
  const token = hasUserAuth ? process.env.TWITCH_TOKEN! : anonymous.token;

  const config: Options = {
    channels,
    debug: process.env.TWITCH_DEBUG === "true",
    profaneFilter: false,
    identity: {
      user: {
        username,
        token,
        refreshToken: process.env.TWITCH_REFRESH_TOKEN,
        code: process.env.TWITCH_CODE ?? "",
      },
    },
  };

  const irc = new IrcClient(config);

  irc.on("message", (_channel, user, message, self) => {
    if (self) {
      return;
    }

    if (!message.toLowerCase().startsWith("!sp")) {
      return;
    }

    const text = message.slice(3).trim();
    if (!text) {
      return;
    }

    options.onCommand(text, user.tags?.["display-name"] ?? user.source?.nick);
  });
}
