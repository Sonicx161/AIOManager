import { Fragment, useMemo, type ReactNode } from 'react'
import {
  parseMarkdown,
  type Align,
  type BlockNode,
  type ElementNode,
  type InlineNode,
} from './markdown-parser'

// Addon "documentation" is usually a GitHub README, markdown with embedded raw HTML.
// The parser keeps an allowlisted AST; this renderer emits React elements, never raw HTML.
function isBadge(src?: string): boolean {
  if (!src) return true
  return /shields\.io|img\.shields|badge|githubusercontent.*\/(actions|workflows)/i.test(src)
}

function MarkdownImage({ src, alt, title }: { src?: string; alt?: string; title?: string }) {
  if (!src || isBadge(src)) return null
  return <img src={src} alt={alt ?? ''} title={title} loading="lazy" className="max-h-32 rounded-lg object-contain" />
}

function renderChildren(nodes: InlineNode[]): ReactNode[] {
  return nodes.map((node, index) => <Fragment key={index}>{renderInline(node)}</Fragment>)
}

function renderElement(node: ElementNode): ReactNode {
  const children = renderChildren(node.children)
  switch (node.tag) {
    case 'a':
      return (
        <a href={node.attrs.href} title={node.attrs.title} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      )
    case 'img':
      return <MarkdownImage src={node.attrs.src} alt={node.attrs.alt} title={node.attrs.title} />
    case 'source':
      return <source srcSet={node.attrs.srcset} media={node.attrs.media} type={node.attrs.type} />
    case 'picture':
      return <picture>{children}</picture>
    case 'br':
      return <br />
    case 'hr':
      return <hr />
    case 'sup':
      return <sup>{children}</sup>
    case 'sub':
      return <sub>{children}</sub>
    case 'kbd':
      return <kbd>{children}</kbd>
    case 'b':
    case 'strong':
      return <strong>{children}</strong>
    case 'i':
    case 'em':
      return <em>{children}</em>
    case 'summary':
      return <summary>{children}</summary>
    case 'details':
      return <details open={node.attrs.open !== undefined}>{children}</details>
    default:
      return <>{children}</>
  }
}

function renderInline(node: InlineNode): ReactNode {
  switch (node.type) {
    case 'text':
      return node.value
    case 'code':
      return <code>{node.value}</code>
    case 'break':
      return <br />
    case 'strong':
      return <strong>{renderChildren(node.children)}</strong>
    case 'em':
      return <em>{renderChildren(node.children)}</em>
    case 'del':
      return <del>{renderChildren(node.children)}</del>
    case 'link':
      return (
        <a href={node.href} title={node.title} target="_blank" rel="noopener noreferrer">
          {renderChildren(node.children)}
        </a>
      )
    case 'image':
      return <MarkdownImage src={node.src} alt={node.alt} title={node.title} />
    case 'element':
      return renderElement(node)
  }
}

function cellStyle(align: Align): { textAlign: 'left' | 'center' | 'right' } | undefined {
  return align ? { textAlign: align } : undefined
}

function renderBlocks(blocks: BlockNode[], tight = false): ReactNode[] {
  return blocks.map((block, index) => <Fragment key={index}>{renderBlock(block, tight)}</Fragment>)
}

function renderBlock(block: BlockNode, tight: boolean): ReactNode {
  switch (block.type) {
    case 'heading': {
      const Tag = `h${block.level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      return <Tag>{renderChildren(block.children)}</Tag>
    }
    case 'paragraph':
      return tight ? <>{renderChildren(block.children)}</> : <p>{renderChildren(block.children)}</p>
    case 'code':
      return (
        <pre>
          <code className={block.lang ? `language-${block.lang}` : undefined}>{block.value}</code>
        </pre>
      )
    case 'blockquote':
      return <blockquote>{renderBlocks(block.children)}</blockquote>
    case 'hr':
      return <hr />
    case 'list': {
      const items = block.items.map((item, index) => (
        <li key={index}>
          {item.checked !== undefined && (
            <input type="checkbox" checked={item.checked} disabled readOnly className="mr-1 align-middle" />
          )}
          {renderBlocks(item.children, block.tight)}
        </li>
      ))
      return block.ordered
        ? <ol start={block.start !== 1 ? block.start : undefined}>{items}</ol>
        : <ul>{items}</ul>
    }
    case 'table':
      return (
        <table>
          <thead>
            <tr>
              {block.header.map((cell, index) => (
                <th key={index} style={cellStyle(block.align[index])}>{renderChildren(cell)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {row.map((cell, cellIndex) => (
                  <td key={cellIndex} style={cellStyle(block.align[cellIndex])}>{renderChildren(cell)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )
    case 'details':
      return (
        <details open={block.attrs.open !== undefined}>
          {block.summary.length > 0 && <summary>{renderChildren(block.summary)}</summary>}
          {renderBlocks(block.children)}
        </details>
      )
  }
}

export default function DiscoverMarkdown({ content }: { content: string }) {
  const blocks = useMemo(() => parseMarkdown(content), [content])
  return (
    <div className="space-y-2 text-sm leading-relaxed text-muted-foreground [&_a]:text-primary [&_a]:underline [&_code]:rounded [&_code]:bg-muted/60 [&_code]:px-1 [&_code]:py-0.5 [&_code]:text-xs [&_h1]:text-base [&_h1]:font-semibold [&_h1]:text-foreground [&_h2]:mt-3 [&_h2]:text-sm [&_h2]:font-semibold [&_h2]:text-foreground [&_img]:my-2 [&_img]:inline-block [&_li]:ml-4 [&_li]:list-disc [&_strong]:text-foreground [&_table]:my-2 [&_table]:block [&_table]:w-full [&_table]:overflow-x-auto [&_table]:text-xs [&_th]:whitespace-nowrap [&_th]:border [&_th]:border-border/40 [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-semibold [&_th]:text-foreground [&_td]:whitespace-nowrap [&_td]:border [&_td]:border-border/40 [&_td]:px-2 [&_td]:py-1">
      {renderBlocks(blocks)}
    </div>
  )
}
