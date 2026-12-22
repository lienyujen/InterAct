const otherPattern = /^(?:(?:[A-Z]|\d+)[.)、]\s*)?(?:其他|其它|other)(?=$|\s|[（(:：_＿])/i

export function surveyOtherOption(options: string[], configured?: string | null) {
  if (configured && options.includes(configured)) return configured
  return options.find(option => otherPattern.test(option.trim()))
}

export function surveyOtherNeedsText(option: string | undefined) {
  return Boolean(option && /請說明|請填寫|please specify/i.test(option))
}
