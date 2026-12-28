const english = {
  title: 'Original exam', ordering: 'Put the following parts in the correct order.',
  translate: (language: string) => `Translate the following into ${language}.`,
  alternativeOrder: 'Use all printed fragments. Accept other grammatical orders with the correct meaning.',
  translationKey: (answer: string) => `Reference translation: ${answer}\nAssess meaning and word order. Accept natural equivalents.`,
  pageLimit: 'Original exams can have up to 30 pages.',
  numbering: 'Use a PDF with selectable text and clearly numbered questions.',
  layout: 'The question numbers and pages could not be matched. Check the PDF layout and numbering.',
  orderingError: (number: string) => `Check the ordering fragments for question ${number}.`,
  matchingError: (number: string) => `The two columns in question ${number} could not be matched.`,
  duplicateOption: 'The same option label appears twice in one question. Check the original exam.',
}

const messages: Record<string, typeof english> = {
  en: english,
  'zh-TW': {
    title: '原卷測驗', ordering: '請把下列詞語排成通順的句子。', translate: language => `請將下列句子譯成${language}。`,
    alternativeOrder: '使用所有原卷詞語。接受意思正確且語序通順的其他排列。',
    translationKey: answer => `參考譯文：${answer}\n依原句意思和譯文語序評分。接受意思相同、自然通順的譯法。`,
    pageLimit: '原卷重派最多支援 30 頁。', numbering: '無法辨識原卷題號。請使用含可選取文字與清楚題號的 PDF。',
    layout: '原卷題號或頁面無法一一對應，請核對 PDF 的版面與編號。',
    orderingError: number => `第 ${number} 題的重排詞語無法區分，請核對原卷。`,
    matchingError: number => `第 ${number} 題的配對兩欄無法一一對應，請核對原卷。`, duplicateOption: '同一題的選項代號重複，請核對原卷。',
  },
  'zh-CN': {
    title: '原卷测验', ordering: '请把下列词语排成通顺的句子。', translate: language => `请将下列句子译成${language}。`,
    alternativeOrder: '使用试卷中的所有词语。意思正确且语序通顺的其他排列也可得分。',
    translationKey: answer => `参考译文：${answer}\n根据原句意思和译文语序评分，接受自然通顺的同义译法。`,
    pageLimit: '按原卷发送最多支持 30 页。', numbering: '无法识别试卷题号。请使用含可选取文字及清楚题号的 PDF。',
    layout: '试卷题号与页面无法一一对应，请核对 PDF 版面与编号。',
    orderingError: number => `第 ${number} 题的排序词语无法区分，请核对试卷。`,
    matchingError: number => `第 ${number} 题的配对两栏无法一一对应，请核对试卷。`, duplicateOption: '一道题中出现重复的选项编号，请核对试卷。',
  },
  ja: {
    title: '原題テスト', ordering: '次の語句を正しい順序に並べてください。', translate: language => `次の文を${language}に訳してください。`,
    alternativeOrder: 'すべての語句を使用します。意味が正しく、文法的に自然な別の語順も認めます。',
    translationKey: answer => `参考訳：${answer}\n原文の意味と訳文の自然さで採点し、同じ意味の別の訳も認めます。`,
    pageLimit: '原題の配信は30ページまで対応しています。', numbering: '問題番号を読み取れませんでした。文字を選択でき、問題番号が明記されたPDFを使用してください。',
    layout: '問題番号とページを対応付けられませんでした。PDFのレイアウトと番号を確認してください。',
    orderingError: number => `問${number}の並べ替えに使う語句を確認してください。`,
    matchingError: number => `問${number}の左右の項目を対応付けられませんでした。`, duplicateOption: '同じ問題に重複した選択肢記号があります。問題用紙を確認してください。',
  },
}

export function originalExamText(locale: string) {
  return messages[locale] ?? english
}
