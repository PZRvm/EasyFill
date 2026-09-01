import { FileText, MapPinned, Quote } from 'lucide-react'
import styled from 'styled-components'
import type { SourceLocation, SourceReference } from '@shared/contracts/task'

const Wrapper = styled.div`
  display: grid;

  .source-reference__item {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.lg} 0;
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .source-reference__item:first-child {
    padding-top: 0;
  }

  .source-reference__item:last-child {
    padding-bottom: 0;
    border-bottom: 0;
  }

  .source-reference__heading,
  .source-reference__location,
  .source-reference__excerpt,
  .source-reference__empty {
    margin: 0;
  }

  .source-reference__heading,
  .source-reference__location {
    display: flex;
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .source-reference__heading {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .source-reference__location {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  .source-reference__excerpt {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
    overflow-wrap: anywhere;
  }

  .source-reference__empty {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }
`

function formatCoordinates(bbox: SourceLocation['bbox']): string | null {
  if (!bbox) return null
  return `区域坐标 ${bbox.join(', ')}`
}

function formatSourceLocation(location?: SourceLocation): string {
  if (!location) return '未提供具体位置'

  const parts: string[] = []
  if (location.page !== undefined) parts.push(`第 ${location.page} 页`)
  if (location.sheet && location.range) parts.push(`${location.sheet}!${location.range}`)
  else if (location.sheet) parts.push(`工作表“${location.sheet}”`)
  else if (location.range) parts.push(`区域 ${location.range}`)
  if (location.section) parts.push(`章节“${location.section}”`)
  if (location.paragraph !== undefined) parts.push(`段落 ${location.paragraph}`)
  if (location.lineStart !== undefined && location.lineEnd !== undefined) {
    parts.push(`第 ${location.lineStart}–${location.lineEnd} 行`)
  } else if (location.lineStart !== undefined) {
    parts.push(`第 ${location.lineStart} 行`)
  }
  const coordinates = formatCoordinates(location.bbox)
  if (coordinates) parts.push(coordinates)

  return parts.length > 0 ? parts.join(' · ') : '未提供具体位置'
}

interface SourceReferenceListProps {
  sources: SourceReference[]
}

// 来源抽屉只消费公开 DTO SourceReference（兼容期旧 Evidence 不得进入现行审核界面），
// 且只展示其中的可读位置；sourceId 仅作稳定键而不面向用户。
export function SourceReferenceList({ sources }: SourceReferenceListProps): React.JSX.Element {
  if (sources.length === 0) {
    return (
      <Wrapper>
        <p className="source-reference__empty">该结果没有可展示的来源引用。</p>
      </Wrapper>
    )
  }

  return (
    <Wrapper>
      {sources.map((source, index) => (
        <article
          className="source-reference__item"
          key={`${source.sourceId}-${source.fileName}-${index}`}
        >
          <h3 className="source-reference__heading">
            <FileText size={16} strokeWidth={2} aria-hidden="true" />
            <span>{source.fileName}</span>
          </h3>
          <p className="source-reference__location">
            <MapPinned size={15} strokeWidth={2} aria-hidden="true" />
            <span>{formatSourceLocation(source.location)}</span>
          </p>
          {source.excerpt ? (
            <blockquote className="source-reference__excerpt">
              <Quote size={15} strokeWidth={2} aria-hidden="true" />
              <span>{source.excerpt}</span>
            </blockquote>
          ) : null}
        </article>
      ))}
    </Wrapper>
  )
}
