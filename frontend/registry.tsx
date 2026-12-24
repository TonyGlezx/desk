/** Page and component registry. Add a page or component here. */

import type { ReactNode } from "react";
import { A2a } from "./a2a";
import { Chatbot } from "./chatbot";
import { Hero } from "./hero";

export const components = {
  hero: Hero,
  chat: Chatbot,
  a2a: A2a,
} as const;

export type Page = {
  path: string;
  title: string;
  render: () => ReactNode;
};

function HomePage() {
  const HeroComponent = components.hero;
  return <HeroComponent />;
}

function HeroPage() {
  const HeroComponent = components.hero;
  return <HeroComponent />;
}

function ChatPage() {
  const ChatComponent = components.chat;
  return <ChatComponent />;
}

function A2aPage() {
  const A2aComponent = components.a2a;
  return <A2aComponent />;
}

export const pages: Page[] = [
  { path: "/", title: "Home", render: () => <HomePage /> },
  { path: "/hero", title: "Hero", render: () => <HeroPage /> },
  { path: "/chat", title: "Chat", render: () => <ChatPage /> },
  { path: "/a2a", title: "A2A", render: () => <A2aPage /> },
];

export function findPage(path: string): Page | undefined {
  return pages.find((page) => page.path === path);
}
