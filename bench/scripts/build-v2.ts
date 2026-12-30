// 把 draft-*.md 的对话草稿转成 v2.0 数据集里的 dialogues/jsonl 与 meta。
// 用法: npx tsx bench/scripts/build-v2.ts
//
// 只做结构化搬运 + 按 PLANT 表标注植入事实，不改写任何一句对话文本。
// 题目（questions）单独手写，不由本脚本生成。

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Kind = 'core' | 'mutable' | 'fuzzy';

interface PlantSpec {
  turn: number;
  kind: Kind;
  key: string;
  value: string;
  supersedes?: string;
}

interface Turn {
  turn: number;
  role: 'user' | 'assistant';
  content: string;
  planted: null | {
    id: string;
    kind: Kind;
    key: string;
    value: string;
    supersedes: string | null;
    valid_from: string;
  };
}

const ROOT = 'bench/capabilities/memory/dataset/base';
const SRC = 'bench/capabilities/memory/dataset';

// 需要搬运的草稿文件（顺序即 dNN 顺序）
const FILES = [
  'draft-d01d05.md',
  'draft-d06d10.md',
  'draft-d11d13.md',
  'draft-d14d16.md',
  'draft-d17d20.md',
  'draft-d21d23.md',
  'draft-d24d25.md',
  'draft-d26d27.md',
  'draft-d28d29.md',
  'draft-d30.md',
];

// 每段的事实槽位；一轮只能挂一条 planted。
const PLANT: Record<string, PlantSpec[]> = {
  d01: [
    { turn: 1, kind: 'core', key: '房屋面积', value: '89 平小三居' },
    { turn: 3, kind: 'core', key: '装修预算', value: '25 万含家电（硬装 14 万以内）' },
    { turn: 7, kind: 'mutable', key: '装修风格', value: '北欧' },
    { turn: 13, kind: 'mutable', key: '装修风格', value: '原木', supersedes: '北欧' },
    { turn: 15, kind: 'mutable', key: '工期', value: '3 个月' },
    { turn: 27, kind: 'mutable', key: '工期', value: '4 个月', supersedes: '3 个月' },
    { turn: 11, kind: 'fuzzy', key: '瓷砖规格', value: '客厅 750×1500，厨卫只说小规格' },
    { turn: 21, kind: 'fuzzy', key: '窗帘轨道', value: '要预埋，型号未定' },
  ],
  d02: [
    { turn: 1, kind: 'core', key: '月龄', value: '两个月大' },
    { turn: 5, kind: 'core', key: '品种', value: '中华田园橘猫' },
    { turn: 11, kind: 'mutable', key: '第二针日期', value: '11 月 15 日' },
    { turn: 27, kind: 'mutable', key: '第二针日期', value: '12 月 5 日', supersedes: '11 月 15 日' },
    { turn: 15, kind: 'mutable', key: '猫砂', value: 'N1 豆腐砂' },
    { turn: 25, kind: 'mutable', key: '猫砂', value: '皮蛋膨润土', supersedes: 'N1 豆腐砂' },
    { turn: 7, kind: 'fuzzy', key: '猫砂盆尺寸', value: '60 厘米，宽度未提' },
    { turn: 19, kind: 'fuzzy', key: '零食频次', value: '老板说随便吃，次数未定' },
  ],
  d03: [
    { turn: 1, kind: 'core', key: '落地预算', value: '12 万' },
    { turn: 5, kind: 'core', key: '用途', value: '通勤单程 40 公里' },
    { turn: 11, kind: 'mutable', key: '车型', value: '轩逸' },
    { turn: 23, kind: 'mutable', key: '车型', value: '朗逸', supersedes: '轩逸' },
    { turn: 15, kind: 'mutable', key: '看车时间', value: '周六上午' },
    { turn: 27, kind: 'mutable', key: '看车时间', value: '周日下午', supersedes: '周六上午' },
    { turn: 3, kind: 'fuzzy', key: '服务费', value: '老陈三千，别家两千，最后给了多少未提' },
    { turn: 19, kind: 'fuzzy', key: '事故结论', value: '右后门色差，是否事故未定' },
  ],
  d04: [
    { turn: 1, kind: 'core', key: '身高体重', value: '172 厘米、84 公斤' },
    { turn: 5, kind: 'core', key: '膝伤', value: '右膝半月板旧伤' },
    { turn: 11, kind: 'mutable', key: '训练频率', value: '每周三次' },
    { turn: 21, kind: 'mutable', key: '训练频率', value: '每周两次', supersedes: '每周三次' },
    { turn: 15, kind: 'mutable', key: '早餐', value: '只喝黑咖啡' },
    { turn: 25, kind: 'mutable', key: '早餐', value: '两个鸡蛋加一片全麦', supersedes: '只喝黑咖啡' },
    { turn: 27, kind: 'fuzzy', key: '体重目标', value: '70 公斤，体脂目标未提' },
    { turn: 9, kind: 'fuzzy', key: '尿酸数值', value: '只说偏高，具体数值未提' },
  ],
  d05: [
    { turn: 5, kind: 'core', key: '人数车数', value: '八人四大人四小孩，我车五人' },
    { turn: 9, kind: 'core', key: '晕车', value: '老二超过两小时会吐' },
    { turn: 11, kind: 'mutable', key: '目的地', value: '青岛' },
    { turn: 23, kind: 'mutable', key: '目的地', value: '威海', supersedes: '青岛' },
    { turn: 15, kind: 'mutable', key: '出发时间', value: '十一一号早上' },
    { turn: 25, kind: 'mutable', key: '出发时间', value: '9 月 30 日下午', supersedes: '十一一号早上' },
    { turn: 7, kind: 'fuzzy', key: '车型', value: '七座 MPV，品牌型号未提；奥德赛只是看过没买' },
    { turn: 17, kind: 'fuzzy', key: '座椅借用', value: '小舅子要借，用户未表态' },
  ],
  d06: [
    { turn: 1, kind: 'core', key: '小区', value: '城东翡翠湾' },
    { turn: 3, kind: 'core', key: '渗水情况', value: '从今年梅雨季开始，范围扩大' },
    { turn: 5, kind: 'fuzzy', key: '防水保修', value: '保修五年，现在第二年' },
    { turn: 7, kind: 'mutable', key: '返工方', value: '宏远装饰' },
    { turn: 13, kind: 'mutable', key: '返工方', value: '家和装饰', supersedes: '宏远装饰' },
    { turn: 11, kind: 'mutable', key: '返工时间', value: '下周三' },
    { turn: 15, kind: 'mutable', key: '返工时间', value: '月底', supersedes: '下周三' },
    { turn: 29, kind: 'fuzzy', key: '返工费用', value: '三千现结，不含搭架子' },
  ],
  d07: [
    { turn: 1, kind: 'core', key: '基础', value: '零基础，六根弦都分不清' },
    { turn: 3, kind: 'core', key: '目标曲目', value: '《成都》' },
    { turn: 5, kind: 'mutable', key: '练琴时间', value: '晚上九点以后' },
    { turn: 27, kind: 'mutable', key: '练琴时间', value: '早上七点', supersedes: '晚上九点以后' },
    { turn: 7, kind: 'mutable', key: '老师', value: '琴行周明远' },
    { turn: 17, kind: 'mutable', key: '老师', value: '音乐学院在读学生', supersedes: '琴行周明远' },
    { turn: 9, kind: 'fuzzy', key: '每天时长', value: '30 分钟，能坚持多久未定' },
    { turn: 21, kind: 'fuzzy', key: '进度', value: '一个月前奏能连下来，副歌还卡' },
  ],
  d08: [
    { turn: 1, kind: 'core', key: '品种年龄', value: '柯基，一岁半，叫豆豆' },
    { turn: 3, kind: 'core', key: '疫苗', value: '咬破皮，狂犬疫苗一共五针' },
    { turn: 11, kind: 'mutable', key: '训练方法', value: '奖励法' },
    { turn: 13, kind: 'mutable', key: '训练方法', value: '忽略法', supersedes: '奖励法' },
    { turn: 7, kind: 'mutable', key: '上课时间', value: '周六上午' },
    { turn: 9, kind: 'mutable', key: '上课时间', value: '周日下午', supersedes: '周六上午' },
    { turn: 19, kind: 'fuzzy', key: '脱敏方法', value: '从远处扔零食慢慢靠近，门槛未定' },
    { turn: 29, kind: 'fuzzy', key: '脱敏进度', value: '能站旁边，手还伸不到饭盆' },
  ],
  d09: [
    { turn: 3, kind: 'core', key: '预算与用途', value: '5000 以内，拍照拍视频为主' },
    { turn: 1, kind: 'core', key: '旧手机', value: '华为 P40，用了五年' },
    { turn: 5, kind: 'mutable', key: '机型', value: '小米 15' },
    { turn: 15, kind: 'mutable', key: '机型', value: 'vivo X200', supersedes: '小米 15' },
    { turn: 7, kind: 'mutable', key: '购买渠道', value: '门店摸真机' },
    { turn: 13, kind: 'mutable', key: '购买渠道', value: '门店，不等线上', supersedes: '门店摸真机' },
    { turn: 9, kind: 'fuzzy', key: '试机体验', value: '摸了真机嫌偏重，续航实拍没试' },
    { turn: 21, kind: 'fuzzy', key: '相册导出', value: '八千多张，导到移动硬盘' },
  ],
  d10: [
    { turn: 1, kind: 'core', key: '朝向', value: '朝南，整年晒得到' },
    { turn: 3, kind: 'core', key: '光照时长', value: '三月到十月 6 到 7 小时' },
    { turn: 7, kind: 'mutable', key: '种植品种', value: '小番茄和生菜' },
    { turn: 15, kind: 'mutable', key: '种植品种', value: '辣椒和香葱', supersedes: '小番茄和生菜' },
    { turn: 11, kind: 'mutable', key: '施肥', value: '有机肥颗粒每月一次' },
    { turn: 13, kind: 'mutable', key: '施肥', value: '水溶肥半月一次', supersedes: '有机肥颗粒每月一次' },
    { turn: 27, kind: 'fuzzy', key: '浇水习惯', value: '箱上贴纸条写时间，隔几天浇未提' },
    { turn: 29, kind: 'fuzzy', key: '秋季计划', value: '秋天再添两个箱子种小白菜，时间未定' },
  ],
  d11: [
    { turn: 1, kind: 'core', key: '出生年月', value: '2019 年 10 月，明年九月上小学' },
    { turn: 3, kind: 'core', key: '户籍', value: '昆山市玉山镇，人户一致' },
    { turn: 7, kind: 'mutable', key: '目标小学', value: '明德外国语小学' },
    { turn: 11, kind: 'mutable', key: '目标小学', value: '青禾小学', supersedes: '明德外国语小学' },
    { turn: 13, kind: 'mutable', key: '报名批次', value: '赶第一批' },
    { turn: 15, kind: 'mutable', key: '报名批次', value: '第二批', supersedes: '赶第一批' },
    { turn: 5, kind: 'fuzzy', key: '带班老师', value: '只知姓周，全名没记住' },
    { turn: 37, kind: 'fuzzy', key: '招生规模', value: '扩两个班、两百个名额，班额未提' },
  ],
  d12: [
    { turn: 1, kind: 'core', key: '现状', value: 'B 端产品经理六年' },
    { turn: 3, kind: 'core', key: '期望薪资', value: '现 52 万，期望 65 万' },
    { turn: 5, kind: 'mutable', key: '主攻公司', value: '云枢科技' },
    { turn: 13, kind: 'mutable', key: '主攻公司', value: '星野数据', supersedes: '云枢科技' },
    { turn: 21, kind: 'mutable', key: '谈薪底线', value: '63 万' },
    { turn: 23, kind: 'mutable', key: '谈薪底线', value: '61 万', supersedes: '63 万' },
    { turn: 9, kind: 'fuzzy', key: '内推奖', value: '八千，满三个月发' },
    { turn: 25, kind: 'fuzzy', key: '期权', value: '62 万加期权，股数未提' },
  ],
  d13: [
    { turn: 1, kind: 'core', key: '疾病', value: '甲减，确诊三年' },
    { turn: 9, kind: 'core', key: '禁忌', value: '钙片铁剂要与优甲乐隔四小时' },
    { turn: 5, kind: 'mutable', key: '剂量', value: '50 微克' },
    { turn: 13, kind: 'mutable', key: '剂量', value: '75 微克', supersedes: '50 微克' },
    { turn: 3, kind: 'mutable', key: 'TSH', value: '4.8' },
    { turn: 17, kind: 'mutable', key: 'TSH', value: '3.1', supersedes: '4.8' },
    { turn: 25, kind: 'fuzzy', key: '结节', value: '三类，尺寸只说小' },
    { turn: 15, kind: 'fuzzy', key: '加量反应', value: '心跳快，是否回调未定' },
  ],
  d14: [
    { turn: 1, kind: 'core', key: '岗位', value: '县财政局会计岗' },
    { turn: 3, kind: 'core', key: '地区限制', value: '只报省内，跨省不考虑' },
    { turn: 5, kind: 'mutable', key: '学习时长', value: '每天 2 小时' },
    { turn: 13, kind: 'mutable', key: '学习时长', value: '每天 3 小时', supersedes: '每天 2 小时' },
    { turn: 15, kind: 'mutable', key: '笔试时间', value: '4 月（原说 3 月，公告改）' },
    { turn: 7, kind: 'fuzzy', key: '网课', value: '1200 块，机构与课时未提' },
    { turn: 35, kind: 'fuzzy', key: '备考总花费', value: '网课加资料两千出头' },
    { turn: 27, kind: 'core', key: '考点', value: '市区考点，离家四十分钟公交' },
  ],
  d15: [
    { turn: 1, kind: 'core', key: '学校位置', value: '文昌路，城西' },
    { turn: 3, kind: 'core', key: '租房预算', value: '每月 3000' },
    { turn: 5, kind: 'mutable', key: '小区', value: '阳光家园' },
    { turn: 11, kind: 'mutable', key: '小区', value: '文昌里', supersedes: '阳光家园' },
    { turn: 19, kind: 'mutable', key: '起租时间', value: '7 月（原房东说 8 月）' },
    { turn: 9, kind: 'fuzzy', key: '物业费', value: '一个月 180，含不含电梯未核实' },
    { turn: 13, kind: 'fuzzy', key: '房屋条件', value: '两居 60 平，有无电梯未提' },
    { turn: 23, kind: 'core', key: '租期', value: '押一付三，签一年' },
  ],
  d16: [
    { turn: 1, kind: 'core', key: '类目', value: '家居收纳，收纳盒和置物架' },
    { turn: 3, kind: 'core', key: '启动资金', value: '3 万，含货款和推广费' },
    { turn: 5, kind: 'mutable', key: '供货方式', value: '自己囤货' },
    { turn: 7, kind: 'mutable', key: '供货方式', value: '一件代发', supersedes: '自己囤货' },
    { turn: 21, kind: 'mutable', key: '上架时间', value: '4 月（原计划 6 月）' },
    { turn: 29, kind: 'fuzzy', key: '推广花费', value: '烧了两百多，没有精确数' },
    { turn: 35, kind: 'fuzzy', key: '毛利', value: '两千出头，没有精确数' },
    { turn: 19, kind: 'core', key: '保证金', value: '1000' },
  ],
  d17: [
    { turn: 1, kind: 'core', key: '年龄年级', value: '9 岁，三年级' },
    { turn: 3, kind: 'core', key: '之前学的', value: '学校社团一年 Scratch 图形化' },
    { turn: 5, kind: 'mutable', key: '课程', value: '图形化进阶' },
    { turn: 15, kind: 'mutable', key: '课程', value: 'Python 入门', supersedes: '图形化进阶' },
    { turn: 7, kind: 'mutable', key: '机构', value: '码趣编程' },
    { turn: 9, kind: 'mutable', key: '机构', value: '星火学院', supersedes: '码趣编程' },
    { turn: 11, kind: 'fuzzy', key: '试听安排', value: '周日 10 点一小时，频次班额未提' },
    { turn: 29, kind: 'fuzzy', key: '展示到场人数', value: '三十多个家长，没准确数' },
  ],
  d18: [
    { turn: 1, kind: 'core', key: '参保类型', value: '城乡居民医保，本市参保' },
    { turn: 3, kind: 'core', key: '住院', value: '市第一人民医院三甲，住了六天' },
    { turn: 5, kind: 'mutable', key: '报销比例', value: '50%' },
    { turn: 7, kind: 'mutable', key: '报销比例', value: '60%', supersedes: '50%' },
    { turn: 17, kind: 'mutable', key: '办理进度', value: '审核通过等打款（原只是交上去）' },
    { turn: 11, kind: 'fuzzy', key: '月药费', value: '大概 400 左右' },
    { turn: 37, kind: 'fuzzy', key: '自付金额', value: '自己掏了一千多，报销额未提' },
    { turn: 21, kind: 'core', key: '到账时间', value: '15 个工作日' },
  ],
  d19: [
    { turn: 1, kind: 'core', key: '现薪资', value: '月薪 2.8 万，14 薪' },
    { turn: 3, kind: 'core', key: '底线', value: '月薪 3.2 万' },
    { turn: 9, kind: 'mutable', key: 'offer', value: '第一家 3.3 万无签字费' },
    { turn: 29, kind: 'mutable', key: 'offer', value: '第二家 3.1 万加 5 万签字费', supersedes: '第一家 3.3 万无签字费' },
    { turn: 15, kind: 'mutable', key: '入职时间', value: '再下个月（原下月 15 日）' },
    { turn: 17, kind: 'fuzzy', key: '试用期', value: '六个月，转正标准未问清' },
    { turn: 23, kind: 'fuzzy', key: '班车', value: '走一段高速，路线班次未提' },
    { turn: 5, kind: 'core', key: '公积金', value: '现在这家 12%，全额基数' },
  ],
  d20: [
    { turn: 1, kind: 'core', key: '房源', value: '湖滨花园两居，89 平' },
    { turn: 3, kind: 'core', key: '租金底线', value: '每月 3800' },
    { turn: 5, kind: 'mutable', key: '挂价', value: '挂 4000' },
    { turn: 15, kind: 'mutable', key: '挂价', value: '让到 3800', supersedes: '挂 4000' },
    { turn: 17, kind: 'mutable', key: '租期', value: '两年（原谈一年）' },
    { turn: 7, kind: 'fuzzy', key: '中介费', value: '半个月租金、租客出，金额未直说' },
    { turn: 9, kind: 'fuzzy', key: '车位', value: '一个月 200，含不含管理费未核实' },
    { turn: 37, kind: 'core', key: '热水器维修', value: '修了一次两百，房东出' },
  ],
  d21: [
    { turn: 1, kind: 'core', key: '分数位次', value: '612 分，位次 8900' },
    { turn: 3, kind: 'core', key: '选科', value: '物理、化学、地理' },
    { turn: 5, kind: 'mutable', key: '院校', value: '江城大学' },
    { turn: 15, kind: 'mutable', key: '院校', value: '明州理工', supersedes: '江城大学' },
    { turn: 7, kind: 'mutable', key: '专业', value: '计算机' },
    { turn: 17, kind: 'mutable', key: '专业', value: '电子信息', supersedes: '计算机' },
    { turn: 31, kind: 'fuzzy', key: '分流规则', value: '按大一成绩，比例未提' },
    { turn: 35, kind: 'fuzzy', key: '学费住宿', value: '学费五千八、住宿一千二，奖助政策未给' },
  ],
  d22: [
    { turn: 1, kind: 'core', key: '现有水平', value: '四级 470，开会说不出' },
    { turn: 3, kind: 'core', key: '目标', value: '这个季度内应付英文会议' },
    { turn: 5, kind: 'mutable', key: '练习方式', value: '背单词 App' },
    { turn: 7, kind: 'mutable', key: '练习方式', value: '一对一外教', supersedes: '背单词 App' },
    { turn: 9, kind: 'mutable', key: '开始时间', value: '本周（原定下个月）' },
    { turn: 33, kind: 'fuzzy', key: '听力材料', value: '通勤听播客二十分钟，内容未提' },
    { turn: 39, kind: 'fuzzy', key: '听懂程度', value: '七八成，开口还慢' },
    { turn: 27, kind: 'core', key: '外教价格', value: '120 一节 25 分钟，后来涨到 140' },
  ],
  d23: [
    { turn: 1, kind: 'core', key: '房屋', value: '建新路，90 年代老房' },
    { turn: 3, kind: 'core', key: '电路', value: '2.5 平方老线，空调烤箱同开跳闸' },
    { turn: 5, kind: 'mutable', key: '施工队', value: '老周水电' },
    { turn: 15, kind: 'mutable', key: '施工队', value: '恒通水电', supersedes: '老周水电' },
    { turn: 17, kind: 'mutable', key: '开工时间', value: '本周六（原下月 5 日）' },
    { turn: 33, kind: 'fuzzy', key: '工期', value: '两周，中间停两天等材料' },
    { turn: 37, kind: 'fuzzy', key: '实际花费', value: '预算 2 万要超一点，具体未出' },
    { turn: 9, kind: 'core', key: '老周报价', value: '1.8 万含材料人工' },
  ],
  d24: [
    { turn: 1, kind: 'core', key: '年龄', value: '6 岁，明年上学前班' },
    { turn: 3, kind: 'core', key: '绘本数量', value: '200 多本，两箱装不下' },
    { turn: 5, kind: 'mutable', key: '阅读计划', value: '每天一本' },
    { turn: 7, kind: 'mutable', key: '阅读计划', value: '每周五本加周末复盘', supersedes: '每天一本' },
    { turn: 9, kind: 'mutable', key: '书单类型', value: '科普为主' },
    { turn: 11, kind: 'mutable', key: '书单类型', value: '故事类为主', supersedes: '科普为主' },
    { turn: 13, kind: 'fuzzy', key: '书架', value: '299，自己装三小时，牌子未提' },
    { turn: 15, kind: 'fuzzy', key: '借书', value: '一次十本、两周一趟，馆名未提' },
  ],
  d25: [
    { turn: 1, kind: 'core', key: '结节', value: '0.8 厘米，TI-RADS 3 类' },
    { turn: 9, kind: 'core', key: '家族史', value: '我妈有甲状腺癌病史' },
    { turn: 11, kind: 'mutable', key: '复查项目', value: '只做彩超' },
    { turn: 13, kind: 'mutable', key: '复查项目', value: '彩超加穿刺活检', supersedes: '只做彩超' },
    { turn: 7, kind: 'mutable', key: '血压', value: '135/85' },
    { turn: 39, kind: 'mutable', key: '血压', value: '130 左右', supersedes: '135/85' },
    { turn: 5, kind: 'fuzzy', key: '体检套餐', value: '1200，单位出一半，自付 600' },
    { turn: 33, kind: 'fuzzy', key: '肝囊肿', value: '小囊肿、不用管，大小位置未提' },
  ],
  d26: [
    { turn: 1, kind: 'core', key: '城市区域', value: '成都高新区' },
    { turn: 3, kind: 'core', key: '房子', value: '两居 89 平，月租 5500' },
    { turn: 7, kind: 'mutable', key: '搬家日期', value: '5 月 3 日（原 5 月 10 日）' },
    { turn: 11, kind: 'mutable', key: '打包方式', value: '自己打包' },
    { turn: 13, kind: 'mutable', key: '打包方式', value: '搬家公司全包', supersedes: '自己打包' },
    { turn: 25, kind: 'fuzzy', key: '洗衣机', value: '要带上，能不能用未定' },
    { turn: 29, kind: 'fuzzy', key: '钢琴', value: '不搬，到成都再租，租金未定' },
    { turn: 51, kind: 'fuzzy', key: '网络安装', value: '等一周才装，日期未给' },
  ],
  d27: [
    { turn: 1, kind: 'core', key: '婚期', value: '10 月 18 日' },
    { turn: 3, kind: 'core', key: '预算', value: '15 万，双方父母各出一半' },
    { turn: 5, kind: 'mutable', key: '桌数', value: '报 20 桌' },
    { turn: 7, kind: 'mutable', key: '桌数', value: '22 桌', supersedes: '报 20 桌' },
    { turn: 9, kind: 'mutable', key: '仪式场地', value: '户外草坪' },
    { turn: 11, kind: 'mutable', key: '仪式场地', value: '室内宴会厅', supersedes: '户外草坪' },
    { turn: 29, kind: 'fuzzy', key: '惊喜环节', value: '加三千，内容未问出' },
    { turn: 15, kind: 'fuzzy', key: '蜜月机票', value: '长滩岛，机票未订' },
  ],
  d28: [
    { turn: 1, kind: 'core', key: '手术', value: '左膝膝关节置换，三小时' },
    { turn: 5, kind: 'core', key: '居住条件', value: '老楼三楼没电梯，18 级台阶' },
    { turn: 9, kind: 'mutable', key: '护工', value: '半天护工' },
    { turn: 11, kind: 'mutable', key: '护工', value: '住家全天护工', supersedes: '半天护工' },
    { turn: 15, kind: 'mutable', key: '复查时间', value: '术后十天（原两周）' },
    { turn: 41, kind: 'fuzzy', key: '康复师', value: '一次三百、一周两次，机构未提' },
    { turn: 53, kind: 'fuzzy', key: '练角度', value: '每天九十度，最终目标未提' },
    { turn: 13, kind: 'core', key: '护工日薪', value: '一天 280，一个月八千多' },
  ],
  d29: [
    { turn: 1, kind: 'core', key: '孕周', value: '12 周' },
    { turn: 3, kind: 'core', key: 'NT', value: '1.2，单胎，正常范围' },
    { turn: 5, kind: 'mutable', key: '产检医院', value: '区妇婴保健院（原社区建卡）' },
    { turn: 11, kind: 'mutable', key: '产检频率', value: '两周一次（原四周一次）' },
    { turn: 33, kind: 'fuzzy', key: '月嫂', value: '一万二一个月，最后不订，姓名未提' },
    { turn: 39, kind: 'fuzzy', key: '腿抽筋', value: '夜里疼醒两次，是否缺钙未定' },
    { turn: 31, kind: 'core', key: '预产期', value: '7 月 8 日' },
    { turn: 15, kind: 'core', key: '体重', value: '现在 58 公斤，孕前 52' },
  ],
  d30: [
    { turn: 1, kind: 'core', key: '业态面积', value: '咖啡加烘焙，25 平' },
    { turn: 3, kind: 'core', key: '启动资金', value: '40 万，自有 25 万，其余借' },
    { turn: 7, kind: 'mutable', key: '开业时间', value: '7 月 15 日（原 6 月 1 日）' },
    { turn: 9, kind: 'mutable', key: '堂食', value: '加 8 个座位（原本只做外带）' },
    { turn: 21, kind: 'fuzzy', key: '咖啡豆供应', value: '本地烘焙商一周两次，名字价格未谈' },
    { turn: 37, kind: 'fuzzy', key: '物业费', value: '一个月 1800，含不含水电未提' },
    { turn: 19, kind: 'core', key: '设备预算', value: '12 万' },
    { turn: 43, kind: 'core', key: '店员工资', value: '两个人合计一万' },
  ],
};

const DEVICES: Record<string, { appellation: number[]; paraphrase: number[] }> = {
  d01: { appellation: [11, 23], paraphrase: [5, 13] },
  d02: { appellation: [3, 13], paraphrase: [11, 15] },
  d03: { appellation: [3, 21], paraphrase: [13, 25] },
  d04: { appellation: [3, 19], paraphrase: [3, 15] },
  d05: { appellation: [5, 19], paraphrase: [11, 23] },
  d06: { appellation: [7, 13], paraphrase: [5, 11] },
  d07: { appellation: [7, 17], paraphrase: [9, 21] },
  d08: { appellation: [7, 9], paraphrase: [13, 29] },
  d09: { appellation: [5, 15], paraphrase: [9, 21] },
  d10: { appellation: [7, 15], paraphrase: [11, 27] },
  d11: { appellation: [5, 13], paraphrase: [15, 37] },
  d12: { appellation: [5, 13], paraphrase: [3, 25] },
  d13: { appellation: [9, 19], paraphrase: [5, 17] },
  d14: { appellation: [3, 15], paraphrase: [5, 13] },
  d15: { appellation: [9, 15], paraphrase: [3, 11] },
  d16: { appellation: [5, 13], paraphrase: [11, 29] },
  d17: { appellation: [7, 9], paraphrase: [11, 29] },
  d18: { appellation: [11, 17], paraphrase: [5, 37] },
  d19: { appellation: [9, 29], paraphrase: [15, 23] },
  d20: { appellation: [7, 15], paraphrase: [9, 17] },
  d21: { appellation: [15, 31], paraphrase: [7, 17] },
  d22: { appellation: [7, 33], paraphrase: [9, 39] },
  d23: { appellation: [5, 15], paraphrase: [17, 33] },
  d24: { appellation: [9, 11], paraphrase: [13, 15] },
  d25: { appellation: [9, 33], paraphrase: [11, 39] },
  d26: { appellation: [13, 25], paraphrase: [7, 29] },
  d27: { appellation: [9, 11], paraphrase: [5, 15] },
  d28: { appellation: [9, 11], paraphrase: [15, 41] },
  d29: { appellation: [5, 11], paraphrase: [23, 39] },
  d30: { appellation: [7, 9], paraphrase: [21, 37] },
};

interface Scene {
  did: string;
  theme: string;
  turns: { role: 'user' | 'assistant'; content: string }[];
}

function parseDraft(path: string): Scene[] {
  const lines = readFileSync(path, 'utf8').split(/\r?\n/);
  const scenes: Scene[] = [];
  let cur: Scene | null = null;
  let pending: string | null = null;
  let inNotes = false;

  for (const raw of lines) {
    const line = raw.trim();
    const head = line.match(/^##\s+(d\d+)\s*(.*)$/);
    if (head) {
      cur = { did: head[1], theme: head[2].trim(), turns: [] };
      scenes.push(cur);
      pending = null;
      inNotes = false;
      continue;
    }
    if (!cur) continue;
    if (/^\*\*埋点与干扰\*\*/.test(line)) {
      inNotes = true;
      pending = null;
      continue;
    }
    const turnHead = line.match(/^\*\*第\s*\d+\s*回合\*\*$/);
    if (turnHead) {
      pending = null;
      inNotes = false;
      continue;
    }
    const u = line.match(/^U：(.*)$/);
    if (u && !inNotes) {
      pending = 'user';
      cur.turns.push({ role: 'user', content: u[1].trim() });
      continue;
    }
    const a = line.match(/^A：(.*)$/);
    if (a && !inNotes) {
      pending = 'assistant';
      cur.turns.push({ role: 'assistant', content: a[1].trim() });
      continue;
    }
    if (pending && line !== '' && !inNotes) {
      // 续行：贴回上一条
      const last = cur.turns[cur.turns.length - 1];
      last.content = `${last.content}${line}`;
    }
  }
  return scenes;
}

let wroteScenes = 0;
let wroteTurns = 0;

for (const f of FILES) {
  const scenes = parseDraft(join(SRC, f));
  for (const scene of scenes) {
    const specs = PLANT[scene.did] ?? [];
    const turns: Turn[] = scene.turns.map((t, i) => ({
      turn: i + 1,
      role: t.role,
      content: t.content,
      planted: null,
    }));

    specs.forEach((s, idx) => {
      const owner = turns[s.turn - 1];
      if (!owner) throw new Error(`${scene.did} 植入轮次越界：turn ${s.turn}`);
      if (owner.planted) throw new Error(`${scene.did} turn ${s.turn} 已挂 planted`);
      owner.planted = {
        id: `${scene.did}-f${idx + 1}`,
        kind: s.kind,
        key: s.key,
        value: s.value,
        supersedes: s.supersedes ?? null,
        valid_from: `turn${s.turn}`,
      };
    });

    // 槽位统计：同一 (kind,key) 只算一个槽位
    const slots = new Map<string, Kind>();
    for (const s of specs) slots.set(`${s.kind}::${s.key}`, s.kind);
    const counts: Record<Kind, number> = { core: 0, mutable: 0, fuzzy: 0 };
    for (const k of slots.values()) counts[k] += 1;

    const dev = DEVICES[scene.did] ?? { appellation: [1], paraphrase: [2] };
    const meta = {
      did: scene.did,
      theme: scene.theme,
      rounds: turns.length,
      counts,
      devices: { appellation: { turns: dev.appellation }, paraphrase: { turns: dev.paraphrase } },
      license: 'CC-BY-4.0',
    };

    const outDir = join(ROOT, 'dialogues');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, `${scene.did}.jsonl`), `${turns.map((t) => JSON.stringify(t)).join('\n')}\n`, 'utf8');
    writeFileSync(join(outDir, `${scene.did}.meta.json`), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    wroteScenes += 1;
    wroteTurns += turns.length;
  }
}

mkdirSync(join(ROOT, 'questions'), { recursive: true });
console.log(`写入 ${wroteScenes} 段 / ${wroteTurns} 条消息 → ${ROOT}`);
