/**
 * 混剪的任务话术:给 AI 看几条原始素材转写出的整句,挑出「开头/介绍老师/介绍产品/结尾」四段。
 * 字段跟 remix-plan.mjs 的 validateSelection 对应,这边写的格式要和那边一致。
 */
import { CATEGORIES, CATEGORY_TITLE } from './remix-plan.mjs';

/**
 * @param {{ targetSeconds?: number, videos: { videoId: string, name: string, units: { id: string, text: string, duration: number }[] }[], used?: { category: string, videoId: string, from: string, to: string }[] }} task
 *   `used`:要生成好几条混剪时,前面几条已经选过的段(这一条要换不一样的,不给就是第一条)
 */
export const proposeSplit = (task) => [
  '从几条口播素材里各挑一段连续的话,拼成一条混剪。这是教育培训的产品推广视频。任务如下(JSON):',
  JSON.stringify(task),
  '',
  '上面 JSON 里 videos 是几条不同的原始素材,每条的 units 是它按时间顺序转写出的整句(id、文字、这句的时长)。',
  ...(task.used?.length ? [
    '',
    'used 是这一批里前面几条混剪已经选过的段(category/videoId/from/to 一样就算重复),这一条不能跟它们',
    '选一模一样的段——同一类别换一条素材,或者同一条素材换一段不一样的句子范围。',
  ] : []),
  '',
  `要挑出固定的四类,顺序就是这四类的顺序:${CATEGORIES.map((c) => `${CATEGORY_TITLE[c]}(${c})`).join(' → ')}。`,
  '- 开头(open):吸引注意力、抛出问题或痛点的那几句,通常在某一条素材的最前面。',
  '- 介绍老师(teacher):讲老师是谁、什么背景、什么资历的那几句。',
  '- 介绍产品(product):讲产品/课程/书是什么、有什么内容、有什么好处的那几句。',
  '- 结尾(end):号召行动、总结、促单的那几句,通常在某一条素材的最后面。',
  '',
  '硬性规则,不能违反:',
  '1. 每一类只能选**一条素材里连续的几句**(从某一句到后面挨着的某一句,中间不能跳过本条素材里的其他句子)。',
  '   不能从好几条素材里各摘一句拼成一类。',
  '2. **四类必须来自四条不同的素材**,同一条素材不能给两个类别用。',
  '3. 挑的第一句不能是接话的半句(比如"这样""所以""然后"开头,接的是前面没选的内容),要能独立听懂。',
  '4. 四类顺序固定(开头→介绍老师→介绍产品→结尾),但不要求它们在原素材里的时间顺序,每类各自去它最合适的那条素材里挑。',
  task.targetSeconds
    ? `5. 四段加起来的总时长要接近 ${task.targetSeconds} 秒(允许上下浮动 10%)。`
    : '5. 四段加起来的总时长默认要在 50-80 秒之间。',
  '',
  '直接回复一个 JSON 数组,不要加别的话、不要用代码块包,刚好四项:',
  `[{ "category": 上面四个英文名之一(${CATEGORIES.join('/')}), "videoId": 选的素材 id, "from": 这类第一句的 id, "to": 这类最后一句的 id }]`,
  '',
  '**videoId 和 from/to 这两种 id,原样照抄 JSON 里给的值,一个字符都不要改**(它们是程序生成的短代号,',
  '比如 "v1"、"v1#3",不是普通文字,改一个字就对不上、会被判不合规要求重选)。name 字段(真实文件名)',
  '只给你看内容是什么用的,不要把 name 当成 videoId 填进去。',
].join('\n');
