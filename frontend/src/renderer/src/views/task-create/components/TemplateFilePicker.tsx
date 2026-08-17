import { FileSpreadsheet, FileUp } from 'lucide-react'
import styled from 'styled-components'

interface TemplateFilePickerProps {
  selectedFile: File | null
  error?: string
  onFilesSelected: (files: FileList | null) => void
}

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};
  padding: ${({ theme }) => theme.spacing.xl};
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.lg};
  background: ${({ theme }) => theme.colors.surface.raised};

  .template-picker__title,
  .template-picker__note,
  .template-picker__file-name,
  .template-picker__file-meta,
  .template-picker__error {
    margin: 0;
  }

  .template-picker__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .template-picker__note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .template-picker__drop-zone {
    min-height: 168px;
    display: grid;
    place-items: center;
    padding: ${({ theme }) => theme.spacing.xl};
    text-align: center;
    border: 1px dashed ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.default};
    cursor: pointer;
  }

  .template-picker__drop-zone:focus-within {
    border-color: ${({ theme }) => theme.colors.border.focus};
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .template-picker__file-input {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
  }

  .template-picker__upload-icon,
  .template-picker__selected-icon {
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .template-picker__upload-icon {
    width: 48px;
    height: 48px;
    margin: 0 auto ${({ theme }) => theme.spacing.md};
    border-radius: ${({ theme }) => theme.radii.lg};
  }

  .template-picker__selected {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .template-picker__selected-icon {
    width: 44px;
    height: 44px;
    flex: 0 0 auto;
    border-radius: ${({ theme }) => theme.radii.md};
  }

  .template-picker__file-name {
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .template-picker__file-meta {
    display: block;
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .template-picker__error {
    color: ${({ theme }) => theme.colors.text.danger};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }
`

function formatFileSize(sizeBytes: number): string {
  return `${(sizeBytes / 1024).toFixed(1)} KB`
}

// 文件选择器只接触浏览器提供的 File 元数据，文件内容仍由后续 Main 能力读取。
export function TemplateFilePicker({
  selectedFile,
  error,
  onFilesSelected
}: TemplateFilePickerProps): React.JSX.Element {
  return (
    <Wrapper as="section" aria-labelledby="task-template-title">
      <div>
        <h2 id="task-template-title" className="template-picker__title">
          Excel 模板
        </h2>
        <p className="template-picker__note">一次仅允许选择一个非空的 .xlsx 文件。</p>
      </div>
      <label className="template-picker__drop-zone">
        <input
          className="template-picker__file-input"
          type="file"
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          multiple
          onChange={(event) => onFilesSelected(event.target.files)}
        />
        {selectedFile ? (
          <span className="template-picker__selected">
            <span className="template-picker__selected-icon" aria-hidden="true">
              <FileSpreadsheet size={21} strokeWidth={1.9} />
            </span>
            <span>
              <span className="template-picker__file-name">{selectedFile.name}</span>
              <span className="template-picker__file-meta">
                {formatFileSize(selectedFile.size)}
              </span>
            </span>
          </span>
        ) : (
          <span>
            <span className="template-picker__upload-icon" aria-hidden="true">
              <FileUp size={23} strokeWidth={1.9} />
            </span>
            <span className="template-picker__file-name">点击选择 Excel 模板</span>
            <span className="template-picker__file-meta">仅支持 .xlsx，不能同时选择多个文件</span>
          </span>
        )}
      </label>
      {error ? (
        <p className="template-picker__error" role="alert">
          {error}
        </p>
      ) : null}
    </Wrapper>
  )
}
