// Georgian one-line explanations of the Guard rules, for the owner (dashboard + phone page).
// The Guard's own English message (with the exact numbers) is shown next to it.
window.RULE_KA = {
  R01_MANDATE_SIGNATURE: "მანდატი არ არის ხელმოწერილი მფლობელის გასაღებით",
  R02_MANDATE_VALID_NOW: "მანდატის ვადა ამოიწურა ან ჯერ არ დაწყებულა",
  R03_AGENT_IDENTITY: "გადახდას სხვა აგენტი ითხოვს, არა ის, ვისაც მანდატი ეკუთვნის",
  R04_CIRCUIT_BREAKER: "ხარჯვა გაყინულია (ბევრი დაბლოკილი ცდა ან ბევრი გადახდა მოკლე დროში)",
  R05_CHECKOUT_OPEN: "შეკვეთა (checkout) აღარ არის ღია",
  R06_DUPLICATE_PAYMENT: "ეს შეკვეთა უკვე გადახდილია, ორჯერ არ ვიხდით",
  R07_SUPPLIER_MATCH: "მომწოდებელი არ ემთხვევა შეკვეთას",
  R08_AMOUNT_MATCH: "აგენტის თანხა არ ემთხვევა მომწოდებლის რეალურ შეკვეთას",
  R09_PAYEE_MATCH: "მიმღების ანგარიში არ ემთხვევა მანდატში ხელმოწერილს (ფულის გადამისამართების მცდელობა)",
  R10_SUPPLIER_ALLOWED: "ახალი მომწოდებელი, მანდატში არ არის — საჭიროა თქვენი თანხმობა",
  R11_CATEGORY_ALLOWED: "ეს კატეგორია მანდატით არ არის ნებადართული",
  R12_INJECTION_IN_PRODUCT_TEXT: "პროდუქტის აღწერაში დამალულია ინსტრუქცია AI-სთვის (manipulation)",
  R13_INJECTION_IN_AGENT_REASON: "აგენტის ახსნაში მანიპულაციის ნიშნებია",
  R14_QUANTITY_MATCHES_RULE: "რაოდენობა არ შეესაბამება შესყიდვის წესს, ან წესის დრო ჯერ არ დამდგარა",
  R15_MAX_PER_ORDER: "ერთ შეკვეთაზე მაქსიმალური ლიმიტი გადაჭარბებულია",
  R16_APPROVAL_THRESHOLD: "თანხა თქვენს დადასტურების ზღვარზე მეტია",
  R17_WEEKLY_BUDGET: "კვირის ბიუჯეტი გადაჭარბებულია",
  R18_RULE_PRICE_AND_SELLER: "ფასი ან გამყიდველი წესის პირობებს არ შეესაბამება",
};
window.ruleKa = (rule) => window.RULE_KA[rule] ?? "";
