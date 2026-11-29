import type { DetailedHTMLProps, HTMLAttributes, ReactNode } from 'react'

type Base = DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement>

/** MDUI Web Components 通用宽松属性；复杂属性在需要时通过 ref 以 property 方式赋值。 */
interface MduiBase extends Base {
  variant?: string
  disabled?: boolean
  selected?: boolean
  activated?: boolean
  icon?: string
  'end-icon'?: string
  'full-width'?: boolean
  label?: string
  src?: string
  fit?: string
  checked?: boolean
  value?: string | number
  placeholder?: string
  dense?: boolean
  vertical?: boolean
  deletable?: boolean
  href?: string
  target?: string
  rel?: string
  open?: boolean
  headline?: string
  description?: string
  closeOnEsc?: boolean
  closeOnOverlayClick?: boolean
  children?: ReactNode
}

declare global {
  namespace JSX {
    interface IntrinsicElements {
      'mdui-button': MduiBase
      'mdui-button-icon': MduiBase
      'mdui-card': MduiBase
      'mdui-chip': MduiBase
      'mdui-avatar': MduiBase
      'mdui-switch': MduiBase
      'mdui-circular-progress': MduiBase
      'mdui-linear-progress': MduiBase
      'mdui-divider': MduiBase
      'mdui-badge': MduiBase
      'mdui-icon': MduiBase
      'mdui-list': MduiBase
      'mdui-list-item': MduiBase
      'mdui-dialog': MduiBase
    }
  }
}

export {}
