// Default categories and categorization rules. Rules match case-insensitively as a substring of
// ` description ` (padded with spaces, so ' ten ' only matches the whole word);
// a pattern written as /.../ is a regular expression. User rules (priority 100) beat these (10).

export const SEED_CATEGORIES = [
  // expense
  ['Groceries', 'expense', '#2a9d8f'],
  ['Dining & Coffee', 'expense', '#e76f51'],
  ['Transport & Fuel', 'expense', '#457b9d'],
  ['Shopping', 'expense', '#f4a261'],
  ['Bills & Utilities', 'expense', '#6d597a'],
  ['Housing', 'expense', '#8d6e63'],
  ['Health', 'expense', '#e63946'],
  ['Kids & Education', 'expense', '#ffb703'],
  ['Entertainment', 'expense', '#b5838d'],
  ['Subscriptions', 'expense', '#7209b7'],
  ['Travel', 'expense', '#0096c7'],
  ['Insurance', 'expense', '#588157'],
  ['Cash & ATM', 'expense', '#adb5bd'],
  ['Fees & Interest', 'expense', '#9d0208'],
  ['Gifts & Donations', 'expense', '#c9184a'],
  ['Debt payments', 'expense', '#6c757d'],
  ['Taxes', 'expense', '#3d405b'],
  ['Other expenses', 'expense', '#999999'],
  // A card bill from the bank whose card isn't synced yet: counted as spending (see reports.js).
  ['Card spending (not itemized)', 'expense', '#4a4e69'],
  ['Pets', 'expense', '#9c6644'],
  // income
  ['Salary', 'income', '#2d6a4f'],
  ['Refunds', 'income', '#52b788'],
  ['Other income', 'income', '#95d5b2'],
  ['Benefits', 'income', '#40916c'],
  // transfer: not counted as income or expense
  ['Credit card bill', 'transfer', '#5c677d'],
  ['Savings & investments', 'transfer', '#3a86ff'],
  ['Internal transfer', 'transfer', '#7d8597'],
  // Buying a home (or another big asset): cash becomes property, so it isn't spending.
  ['Home purchase', 'transfer', '#bc6c25'],
];

export const SEED_RULES = [
  // The Cal bill paid from the FIBI account would double-count every card purchase.
  ['Credit card bill', 'description', [' כאל', 'ויזה כאל', 'כ.א.ל', 'ויזה', 'visa cal', 'כרטיסי אשראי', 'ישראכרט', 'מקס איט', 'max it', 'אמריקן אקספרס', 'לאומי קארד']],
  ['Savings & investments', 'description', ['פיקדון', 'פקדון', 'חיסכון', 'קופת גמל', 'קרן השתלמות', 'ני"ע', 'ניירות ערך', 'interactive brokers', 'הפקדה לחסכון',
    'נע-קניה', 'נע-מכירה', 'גמל', 'פנסיה', 'השתלמות', 'אקסלנס', 'אלטשולר', 'מיטב', 'ילין לפידות', 'פסגות', 'מור השקעות']],
  // Moving your own money: between accounts, or between currencies.
  ['Internal transfer', 'description', ['מט"ח', 'מטח', 'המרת', 'העברה מהחשבון', 'העברה לח.נוסף', 'העברה לחשבון', 'העברה בין חשבונות', 'העברה עצמית']],
  // "זיכוי מב.פועלים …": money arriving from another bank (beats the plain "זיכוי" refund rule).
  ['Internal transfer', 'description', ['זיכוי מב.', 'זיכוי מבנק', 'העברה מבנק'], 'in'],
  ['Salary', 'description', ['משכורת', 'מ.שכר', ' שכר ', 'salary', 'payroll']],
  ['Groceries', 'description', ['שופרסל', 'רמי לוי', 'יוחננוף', 'ויקטורי', ' מגה ', 'אושר עד', 'טיב טעם', 'חצי חינם', 'יינות ביתן', 'am:pm', 'סופר', 'מכולת', 'פרש מרקט', 'קרפור', 'carrefour', 'שוק', 'מעדני']],
  ['Dining & Coffee', 'description', ['wolt', 'וולט', 'תן ביס', '10bis', 'cibus', 'סיבוס', 'ארומה', 'קפה', 'cafe', 'coffee', 'מסעדת', 'מסעדה', 'פיצה', 'pizza', 'בורגר', 'burger', "מקדונלד", 'mcdonald', 'שווארמה', 'פלאפל', 'סושי', 'גלידה', 'מאפה', 'בית קפה', 'לנדוור', 'גרג']],
  // A pet's vet and food (beats a Health or Groceries match on the same name).
  ['Pets', 'description', ['וטרינר', 'וטרינרי', 'פט שופ', 'פטשופ', 'pet shop', 'petshop', 'חיות מחמד', 'מזון לחיות', 'zoomarket', 'זומרקט']],
  // A cafeteria is food out, even inside a health fund's building (a cafeteria named after the health fund isn’t Maccabi).
  ['Dining & Coffee', 'description', ['קפיטריה', 'קפטריה', 'מזנון', 'קנטינה']],
  ['Transport & Fuel', 'description', [' פז ', 'דלק', 'סונול', 'דור אלון', 'yellow', ' ten ', 'רב קו', 'רב-קו', 'gett', 'גט טקסי', 'moovit', 'פנגו', 'pango', 'סלופארק', 'cellopark', 'כביש 6', 'כביש חוצה', 'חניון', 'חניה', 'רכבת ישראל', 'אגד', ' דן ', 'מוסך', 'טסט', 'yango', 'bolt', 'uber']],
  ['Bills & Utilities', 'description', ['חברת החשמל', 'חשמל', 'מקורות', ' מי ', 'תאגיד', 'בזק', 'פרטנר', 'partner', 'סלקום', 'cellcom', ' הוט ', ' hot ', ' yes ', 'גולן טלקום', 'פלאפון', '012', '019', 'אמישראגז', 'סופרגז', 'פזגז', 'ארנונה', 'עיריית', 'עירית', 'ועד בית']],
  // Housing is the rent itself; home-goods stores are shopping.
  ['Housing', 'description', ['שכירות', 'שכר דירה', 'דמי שכירות']],
  ['Shopping', 'description', [' ace ', 'הום סנטר', 'איקאה', 'ikea', 'טמבור', 'אייס']],
  ['Health', 'description', ['מכבי', 'כללית', 'מאוחדת', 'לאומית', 'סופר-פארם', 'סופר פארם', 'super-pharm', ' be ', 'בית מרקחת', 'פארם', 'רופא', 'מרפאה', 'שיניים', 'אופטיקה', 'קופת חולים']],
  ['Kids & Education', 'description', [' גן ', 'בית ספר', 'צהרון', 'חוג', 'משרד החינוך', 'אוניברסיטה', 'מכללה', 'סטימצקי', 'צומת ספרים', 'udemy', 'coursera']],
  ['Entertainment', 'description', ['סינמה', 'cinema', 'יס פלאנט', 'רב חן', 'הופעה', 'כרטיסים', 'eventim', 'לאן', 'steam', 'playstation', 'xbox', 'nintendo', 'הולמס פלייס', 'holmes place', 'כושר', 'gym']],
  ['Subscriptions', 'description', ['netflix', 'spotify', 'apple.com', 'itunes', 'google', 'youtube', 'disney', 'openai', 'chatgpt', 'anthropic', 'claude.ai', 'prime video', 'amazon prime', 'dropbox', 'icloud', 'microsoft', 'github', 'adobe', 'patreon']],
  ['Shopping', 'description', ['amazon', 'אמזון', 'aliexpress', 'עלי אקספרס', 'ebay', 'shein', 'temu', 'זארה', 'zara', 'h&m', 'קסטרו', 'פוקס', ' fox ', 'ksp', 'באג', 'ivory', 'איבורי', 'מחסני חשמל', 'שקם אלקטריק', 'terminal x', '/\\bnext\\b/', 'נקסט', 'decathlon', 'דקטלון', 'נייקי', 'nike', 'adidas']],
  ['Travel', 'description', ['אל על', 'el al', 'ישראייר', 'ארקיע', 'booking.com', 'airbnb', 'expedia', 'ryanair', 'wizz', 'easyjet', 'מלון', 'hotel', 'נתב"ג', 'duty free']],
  ['Insurance', 'description', ['ביטוח', 'הראל', 'מגדל', 'הפניקס', ' כלל ', 'מנורה', 'איילון', 'ביטוח ישיר', 'aig', 'שומרה', 'ליברה', 'wobi', ]],
  ['Insurance', 'description', ['ביטוח לאומי'], 'out'],
  // Money National Insurance pays you (child allowance, maternity, unemployment…).
  ['Benefits', 'description', ['/ב[י]?טוח לאומי/', 'קצבת', 'קצבה', 'דמי לידה', 'דמי אבטלה', 'מענק'], 'in'],
  ['Cash & ATM', 'description', ['כספומט', 'משיכת מזומן', 'משיכה מכספומט', 'מזומן']],
  ['Fees & Interest', 'description', ['עמלה', 'עמלת', 'דמי ניהול', 'דמי כרטיס', 'ריבית חובה', 'ריבית']],
  ['Debt payments', 'description', ['הלוואה', 'משכנתא', 'החזר הלוואה', 'פרעון']],
  ['Gifts & Donations', 'description', ['תרומה', 'עמותת', 'עמותה', 'מתנה', 'jgive', 'ישראל תורמת']],
  ['Refunds', 'description', ['החזר', 'זיכוי', 'refund', 'ביטול עסקה']],

  // Visa Cal reports a merchant sector (branchCodeDesc); used when no description rule matched.
  ['Groceries', 'scraper_category', ['מזון', 'מרכולים', 'סופרמרקט', 'מכולת']],
  ['Dining & Coffee', 'scraper_category', ['מסעד', 'קפה', 'בתי אוכל', 'מזון מהיר']],
  ['Transport & Fuel', 'scraper_category', ['דלק', 'רכב', 'תחבורה', 'חניה']],
  ['Bills & Utilities', 'scraper_category', ['תקשורת', 'עירי', 'ממשל', 'חשמל וגז', 'מים']],
  ['Health', 'scraper_category', ['רפוא', 'בריאות', 'פארמ', 'קוסמטיקה']],
  ['Shopping', 'scraper_category', ['אופנה', 'הלבשה', 'הנעלה', 'מחשבים', 'אלקטרוניקה', 'כלבו', 'ריהוט', 'בית וגן', 'ספורט']],
  ['Travel', 'scraper_category', ['תיירות', 'טיס', 'מלונ', 'נופש']],
  ['Entertainment', 'scraper_category', ['פנאי', 'בילוי', 'תרבות']],
  ['Insurance', 'scraper_category', ['ביטוח']],
  ['Kids & Education', 'scraper_category', ['חינוך', 'ספרים', 'צעצוע', 'ילדים']],
  ['Taxes', 'description', ['מס הכנסה', 'נציבות מס', 'רשות המסים', 'מע"מ', 'מס שבח', 'מס רכישה']],
];
