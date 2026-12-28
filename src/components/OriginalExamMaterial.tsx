import type { ExamFigure, OriginalExam } from '../../supabase/functions/_shared/original-exam'

export function OriginalExamMaterial({ exam, index, imageLabel }: { exam: OriginalExam; index: number; imageLabel: string }) {
  function figuresFor(select: (figure: ExamFigure, page: number) => boolean) {
    return exam.pages.flatMap(page => page.figures?.map((figure, at) => select(figure, page.number) &&
      <div className="original-exam-figure" key={`${page.number}:${at}`}
        style={{ aspectRatio: (page.width * figure.width) / (page.height * figure.height) }}>
        <img src={page.image} loading="lazy" alt={`${imageLabel} ${page.number}`}
          style={{ width: (100 / figure.width) + '%', left: (-100 * figure.x / figure.width) + '%', top: (-100 * figure.y / figure.height) + '%' }} />
      </div>) || [])
  }

  return <>
    {exam.items[index]?.regions?.map((region, at) => {
      const page = exam.pages.find(entry => entry.number === region.page)
      return page && <div className="original-exam-figure" key={`question-${index}-${at}`}
        style={{ aspectRatio: page.width * region.width / (page.height * region.height) }}>
        <img src={page.image} loading="lazy" alt={`${imageLabel} ${page.number}`}
          style={{ width: (100 / region.width) + '%', left: (-100 * region.x / region.width) + '%', top: (-100 * region.y / region.height) + '%' }} />
      </div>
    })}
    {exam.groups.map((group, groupIndex) => {
      const associated = exam.items.findIndex(item => item.group === groupIndex)
      if (index !== (group.beforeItem ?? Math.max(0, associated))) return null
      const figures = figuresFor(figure => figure.group === groupIndex)
      return <section key={groupIndex} data-exam-material={groupIndex} className="original-exam-passage">
        {group.title && <h3>{group.title}</h3>}
        {group.text && <p>{group.text}</p>}
        {figures}
      </section>
    })}
    {figuresFor((figure, page) => {
      if (figure.group !== undefined) return false
      const firstOnPage = exam.items.findIndex(item => item.page === page)
      return index === (figure.beforeItem ?? Math.max(0, firstOnPage))
    })}
  </>
}
