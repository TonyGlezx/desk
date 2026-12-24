/** Sidebar links. Kept out of the page registry so chat and the shell can share them. */

const links = [
  { href: "/", label: "Home" },
  { href: "/hero", label: "Hero" },
  { href: "/chat", label: "Chat" },
  { href: "/a2a", label: "A2A" },
] as const;

export function SideNav({ path, onNavigate }: { path: string; onNavigate?: () => void }) {
  return (
    <nav className="side-nav" aria-label="Pages">
      {links.map((item) => (
        <a
          key={item.href}
          href={item.href}
          aria-current={item.href === path ? "page" : undefined}
          onClick={onNavigate}
        >
          {item.label}
        </a>
      ))}
    </nav>
  );
}
