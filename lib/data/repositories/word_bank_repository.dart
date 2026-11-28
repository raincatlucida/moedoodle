import 'dart:math';

class WordEntry {
  const WordEntry({
    required this.word,
    required this.aliases,
    required this.category,
  });

  final String word;
  final List<String> aliases;
  final String category;
}

class WordBankRepository {
  static const Map<String, String> _categories = {
    '成语': '杯弓蛇影|画蛇添足|对牛弹琴|守株待兔|亡羊补牢|井底之蛙|一箭双雕|打草惊蛇|鱼目混珠|叶公好龙|狐假虎威|鸡飞狗跳|虎头蛇尾|如鱼得水|鹤立鸡群|闻鸡起舞|画龙点睛|望梅止渴|掩耳盗铃|盲人摸象|龟兔赛跑|一石二鸟|雪中送炭|火上浇油|水滴石穿|百发百中|骑虎难下|马到成功|对症下药|大海捞针',
    '小吃': '臭豆腐|糖葫芦|烤红薯|爆米花|棉花糖|炸鸡|薯条|汉堡|披萨|包子|饺子|烧卖|汤圆|月饼|油条|豆浆|煎饼果子|鸡蛋仔|小笼包|春卷|蛋挞|冰淇淋|奶茶|麻花|烧烤|热狗|三明治|面包|曲奇|寿司',
    '动物': '小猫|小狗|兔子|熊猫|大象|长颈鹿|狮子|老虎|猴子|企鹅|海豚|鲸鱼|鲨鱼|金鱼|青蛙|乌龟|蝴蝶|蜜蜂|蜻蜓|蚂蚁|螃蟹|章鱼|小鸡|鸭子|绵羊|奶牛|小猪|小马|松鼠|刺猬',
    '日常': '雨伞|眼镜|书包|台灯|牙刷|毛巾|杯子|茶壶|手机|电脑|电视|冰箱|洗衣机|电风扇|闹钟|钥匙|剪刀|铅笔|橡皮|尺子|帽子|手套|围巾|袜子|鞋子|自行车|汽车|火车|飞机|轮船',
    '水果': '苹果|香蕉|西瓜|葡萄|草莓|菠萝|柚子|橘子|橙子|柠檬|芒果|桃子|梨子|樱桃|蓝莓|荔枝|龙眼|石榴|柿子|哈密瓜|火龙果|猕猴桃|榴莲|椰子|山竹|百香果|红枣|杨桃|桑葚|莲雾',
    '运动': '踢足球|打篮球|打排球|打羽毛球|打乒乓球|打网球|游泳|跳水|跑步|跳绳|踢毽子|转呼啦圈|跳高|跳远|跨栏|举重|拳击|击剑|射箭|滑板|滑雪|溜冰|攀岩|划船|冲浪|骑马|拔河|打台球|打保龄球|丢沙包',
    '自然': '太阳|月亮|星星|白云|彩虹|雨滴|闪电|雪花|冰雹|大山|火山|瀑布|河流|湖泊|海浪|沙丘|小岛|冰川|竹子|松树|枫叶|荷花|睡莲|向日葵|仙人掌|蒲公英|蘑菇|石头|贝壳|珊瑚',
  };

  static const Map<String, List<String>> _aliases = {
    '踢足球': ['足球'],
    '打篮球': ['篮球'],
    '打乒乓球': ['乒乓球'],
    '小猫': ['猫', '猫咪'],
    '小狗': ['狗', '狗狗'],
    '自行车': ['单车'],
    '电风扇': ['风扇'],
    '糖葫芦': ['冰糖葫芦'],
    '烤红薯': ['烤地瓜'],
    '汉堡': ['汉堡包'],
    '龙眼': ['桂圆'],
    '猕猴桃': ['奇异果'],
    '菠萝': ['凤梨'],
    '橘子': ['桔子'],
    '樱桃': ['车厘子'],
    '披萨': ['比萨'],
    '冰淇淋': ['冰激凌'],
    '乌龟': ['龟'],
    '梨子': ['梨'],
    '西红柿': ['番茄'],
    '泡面': ['方便面'],
    '公交车': ['公共汽车'],
    '出租车': ['的士'],
    '潜水艇': ['潜艇'],
  };

  static const List<String> _funEntries = [
    '橘猫', '黑猫', '白猫', '三花猫', '猫爪', '猫耳朵', '猫尾巴', '猫胡须', '猫窝', '猫碗',
    '猫罐头', '猫抓板', '逗猫棒', '猫铃铛', '猫砂盆', '猫薄荷', '戴围巾的猫', '睡在盒子里的猫',
    '偷鱼的橘猫', '晒太阳的猫', '躲在沙发下的猫', '踩奶的猫', '追尾巴的猫', '抓蝴蝶的猫',
    '伸懒腰的猫', '钻纸袋的猫', '抓沙发的猫', '戴皇冠的猫', '骑扫帚的猫', '窗台上的猫',
    '挠门的猫', '猫咪打哈欠', '给自己照镜子的猫', '坐热气球的猫', '钓鱼的猫', '藏在雪人里的猫',
    '弹钢琴的猫', '给猫洗澡', '猫咪做寿司', '月亮上的猫', '抱枕变成喷泉', '被风吹翻的伞',
    '半夜停电', '打翻墨水瓶', '洗衣机吐泡泡', '在楼梯上搬床', '穿错鞋', '融化的雪糕',
    '在烤箱里发胀的面包', '西瓜船', '豆腐叠罗汉', '在锅里跳舞的饺子', '黄油煎蘑菇',
    '打翻的果酱', '冰块里的草莓', '双彩虹', '雪地里的脚印', '睡莲池上的纸船', '火山喷发',
    '雨后蜘蛛网', '干涸的水塘', '雪松上的鸟窝', '夜光海浪', '雪地里的火车', '并排骑行',
    '飞机穿过云层', '汽车抛锚', '山谷里的索道', '独木舟漂流', '港口卸货', '月球车',
    '低头看画的雕像', '画到一半的自画像', '摔裂的陶罐', '弹钢琴的章鱼', '颜料溅到窗上',
    '在墙上画彩虹', '用纸折成剧院', '发芽的铅笔',
  ];

  static List<String> get categoryNames => ['全部', ..._categories.keys, '趣味'];

  final Random _random;

  WordBankRepository({Random? random}) : _random = random ?? Random();

  List<WordEntry> entriesForCategory(String category) {
    final result = <WordEntry>[];
    if (category == '全部' || _categories.containsKey(category)) {
      final keys = category == '全部' ? _categories.keys : [category];
      for (final key in keys) {
        for (final word in _categories[key]!.split('|')) {
          result.add(WordEntry(
            word: word,
            aliases: _aliases[word] ?? const [],
            category: key,
          ));
        }
      }
    }
    if (category == '全部' || category == '趣味') {
      for (final word in _funEntries) {
        result.add(WordEntry(
          word: word,
          aliases: _aliases[word] ?? const [],
          category: '趣味',
        ));
      }
    }
    return result;
  }

  List<String> aliasesFor(String word) =>
      List<String>.unmodifiable(_aliases[word] ?? const []);

  WordEntry? findEntry(String word) {
    for (final entry in entriesForCategory('全部')) {
      if (entry.word == word) return entry;
    }
    return null;
  }

  List<WordEntry> drawChoices(
    String category, {
    int count = 3,
    Set<String> usedWords = const {},
  }) {
    if (count <= 0) return const [];
    final all = entriesForCategory(category);
    if (all.isEmpty) return const [];
    var pool = all.where((e) => !usedWords.contains(e.word)).toList();
    if (pool.length < count) {
      pool = List<WordEntry>.from(all);
    }
    pool.shuffle(_random);
    return pool.take(count).toList();
  }
}
