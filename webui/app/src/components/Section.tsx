import type { ReactNode } from 'react'

interface Props {
  title: string
  desc?: string
  actions?: ReactNode
  children: ReactNode
  bodyClassName?: string
  progress?: boolean
}

export default function Section({ title, desc, actions, children, bodyClassName = '', progress = false }: Props) {
  return (
    <section className="card">
      <header className="card-head">
        <div className="card-head-text">
          <h2 className="card-title truncate">{title}</h2>
          {desc && <p className="card-desc truncate">{desc}</p>}
        </div>
        {actions && <div className="card-actions">{actions}</div>}
      </header>
      {progress && <mdui-linear-progress className="section-progress" />}
      <div className={bodyClassName}>{children}</div>
    </section>
  )
}
