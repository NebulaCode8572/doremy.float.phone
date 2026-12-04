import type { VocabularyWord } from "@/lib/vocabulary-storage";

// 初始小词表用于首次打开时的功能演示；完整 CET-6 词库将在后续数据接入步骤加入。
export const VOCABULARY_STARTER_WORDS: VocabularyWord[] = [
  ["abandon","əˈbændən","v.","放弃；抛弃","He abandoned the plan."],
  ["abstract","ˈæbstrækt","adj./n.","抽象的；摘要",""],
  ["accommodate","əˈkɒmədeɪt","v.","容纳；适应",""],
  ["accurate","ˈækjərət","adj.","准确的；精确的",""],
  ["acknowledge","əkˈnɒlɪdʒ","v.","承认；确认",""],
  ["adequate","ˈædɪkwət","adj.","足够的；适当的",""],
  ["advocate","ˈædvəkeɪt","v./n.","提倡；拥护者",""],
  ["ambiguous","æmˈbɪɡjuəs","adj.","模棱两可的",""],
  ["analyze","ˈænəlaɪz","v.","分析；解析",""],
  ["apparent","əˈpærənt","adj.","明显的；表面上的",""],
  ["approach","əˈprəʊtʃ","n./v.","方法；接近",""],
  ["appropriate","əˈprəʊpriət","adj.","适当的；恰当的",""],
  ["assess","əˈses","v.","评估；评价",""],
  ["assume","əˈsjuːm","v.","假定；承担",""],
  ["attain","əˈteɪn","v.","达到；获得",""],
  ["authority","ɔːˈθɒrəti","n.","权威；当局",""],
  ["beneficial","ˌbenɪˈfɪʃl","adj.","有益的；有利的",""],
  ["capacity","kəˈpæsəti","n.","能力；容量",""],
  ["circumstance","ˈsɜːkəmstæns","n.","情况；环境",""],
  ["consequently","ˈkɒnsɪkwəntli","adv.","因此；结果",""],
  ["considerable","kənˈsɪdərəbl","adj.","相当大的；可观的",""],
  ["consistent","kənˈsɪstənt","adj.","一致的；持续的",""],
  ["contemporary","kənˈtemprəri","adj.","当代的；同时代的",""],
  ["contribute","kənˈtrɪbjuːt","v.","贡献；促成",""],
  ["controversial","ˌkɒntrəˈvɜːʃl","adj.","有争议的",""],
].map(([word, phonetic, partOfSpeech, meaning, example], index) => ({
  id: `cet6-starter-${index + 1}`, word, phonetic, partOfSpeech, meaning, example,
  source: "builtin" as const, nextReviewAt: 0, intervalDays: 1, ease: 2.3,
}));
