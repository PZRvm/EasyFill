import { FileCheck2, ShieldCheck } from 'lucide-react'
import styled from 'styled-components'

const Wrapper = styled.div`
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: ${({ theme }) => theme.spacing.md};

  .processing-notices__item {
    display: grid;
    grid-template-columns: 36px 1fr;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .processing-notices__mark {
    width: 36px;
    height: 36px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .processing-notices__title,
  .processing-notices__copy {
    margin: 0;
  }

  .processing-notices__title {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .processing-notices__copy {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  @media (max-width: 860px) {
    grid-template-columns: 1fr;
  }
`

// 固定说明独立封装，确保新建页面只保留表单状态和提交流程。
export function ProcessingNotices(): React.JSX.Element {
  return (
    <Wrapper as="section" aria-label="处理说明">
      <article className="processing-notices__item">
        <span className="processing-notices__mark" aria-hidden="true">
          <FileCheck2 size={18} strokeWidth={2} />
        </span>
        <div>
          <p className="processing-notices__title">始终生成新文件</p>
          <p className="processing-notices__copy">原始模板保持不变，确认后另行生成填写结果。</p>
        </div>
      </article>
      <article className="processing-notices__item">
        <span className="processing-notices__mark" aria-hidden="true">
          <ShieldCheck size={18} strokeWidth={2} />
        </span>
        <div>
          <p className="processing-notices__title">最小化远程数据</p>
          <p className="processing-notices__copy">
            远程只接收当前字段命中的 Fact 或 DocumentUnit。
          </p>
        </div>
      </article>
    </Wrapper>
  )
}
