import { isValidElement, type ReactNode } from "react";
import Link from "next/link";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import GithubSlugger from "github-slugger";
import { Link as LinkIcon } from "lucide-react";
import { rewriteDocHref } from "@/lib/docs";
import { CopyCode } from "./copy-code";

/** Plain text of rendered children, for heading ids and copy buttons. */
function toText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(toText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return toText(node.props.children);
  return "";
}

function components(slugger: GithubSlugger): Components {
  const heading = (Tag: "h2" | "h3", className: string) =>
    function Heading({ children }: { children?: ReactNode }) {
      const id = slugger.slug(toText(children));
      return (
        <Tag id={id} className={`group scroll-mt-20 ${className}`}>
          <a href={`#${id}`} className="inline-flex items-center gap-2 no-underline">
            {children}
            <LinkIcon className="size-3.5 text-muted-foreground opacity-0 transition group-hover:opacity-100" aria-hidden />
          </a>
        </Tag>
      );
    };

  return {
    h1: ({ children }) => <h1 className="mt-10 mb-4 text-2xl font-semibold tracking-tight">{children}</h1>,
    h2: heading("h2", "mt-12 mb-4 border-b pb-2 text-xl font-semibold tracking-tight"),
    h3: heading("h3", "mt-8 mb-3 text-base font-semibold"),
    p: ({ children }) => <p className="my-4 leading-7">{children}</p>,
    ul: ({ children }) => <ul className="my-4 list-disc space-y-1.5 pl-6 leading-7 marker:text-muted-foreground">{children}</ul>,
    ol: ({ children }) => <ol className="my-4 list-decimal space-y-1.5 pl-6 leading-7 marker:text-muted-foreground">{children}</ol>,
    li: ({ children }) => <li className="pl-1">{children}</li>,
    strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
    hr: () => <hr className="my-10" />,
    blockquote: ({ children }) => <blockquote className="my-4 border-l-2 pl-4 text-muted-foreground">{children}</blockquote>,
    a: ({ href, children }) => {
      const to = rewriteDocHref(href);
      const cls = "font-medium text-brand underline underline-offset-4 hover:no-underline";
      if (to?.startsWith("/")) return <Link href={to} className={cls}>{children}</Link>;
      if (to?.startsWith("#")) return <a href={to} className={cls}>{children}</a>;
      return <a href={to} className={cls} target="_blank" rel="noopener noreferrer">{children}</a>;
    },
    code: ({ children }) => (
      <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.85em] break-words">{children}</code>
    ),
    pre: ({ children }) => {
      // `children` is the <code> element; render its raw text ourselves.
      const codeEl = isValidElement<{ className?: string; children?: ReactNode }>(children) ? children : null;
      const code = toText(codeEl?.props.children ?? children).replace(/\n$/, "");
      const lang = /language-([\w-]+)/.exec(codeEl?.props.className ?? "")?.[1];
      return (
        <div className="group relative my-5">
          {lang && <span className="absolute top-2 left-3 text-[11px] font-medium text-muted-foreground uppercase">{lang}</span>}
          <pre className={`overflow-x-auto rounded-lg border bg-muted/50 p-4 font-mono text-[13px] leading-6 ${lang ? "pt-8" : ""}`}>
            <code>{code}</code>
          </pre>
          <CopyCode code={code} />
        </div>
      );
    },
    table: ({ children }) => (
      <div className="my-6 overflow-x-auto rounded-lg border">
        <table className="w-full border-collapse text-sm">{children}</table>
      </div>
    ),
    thead: ({ children }) => <thead className="bg-muted/50">{children}</thead>,
    th: ({ children }) => <th className="border-b px-3 py-2 text-left font-medium whitespace-nowrap">{children}</th>,
    td: ({ children }) => <td className="border-b px-3 py-2 align-top [tr:last-child_&]:border-b-0">{children}</td>,
  };
}

/** Renders trusted Markdown from /docs (raw HTML is not enabled). */
export function Markdown({ source }: { source: string }) {
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={components(new GithubSlugger())}>
      {source}
    </ReactMarkdown>
  );
}
