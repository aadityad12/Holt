// Filled silhouettes with open counters, cut on the same rising curve as the otter's wake.
// Keep the 24-unit drawings legible at the rail's 18–20px size.
export const appSymbols = {
  // A reply swept into the tail of a speech bubble.
  chat: "M2 21Q5 18 4 15C-1 8 6 2 13 2C25 2 25 16 15 18Q9 19 2 21ZM5 13C10 14 12 8 19 8C13 5 9 12 5 13Z",
  // A watchful eye with a glint above the river.
  scout:
    "M1 13C6 4 15 1 23 10C19 19 8 21 1 13ZM5 13Q12 19 20 10Q12 3 5 13ZM16 11.5A3.5 3.5 0 1 1 9 11.5A3.5 3.5 0 1 1 16 11.5ZM13 10A1 1 0 1 0 15 10A1 1 0 1 0 13 10Z",
  // A letter settling into a curved tray.
  inbox:
    "M4 5Q4 4 6 4H19Q21 4 21 5L12 11ZM4 8L12 13.5L21 8V12Q17 12 14 15H10Q8 12 4 12ZM2 14Q6 14 9 17H15Q18 14 22 14L21 18Q20 21 17 21H7Q4 21 3 18Z",
  // A folded application in flight.
  applier: "M1 12Q12 5 22 3Q21 13 15 22L11 15L18 7L8 14ZM8 16L10 17L7 21Z",
  // Stadium seen from above, with an open entrance between the stands.
  arena:
    "M1 9A11 5.5 0 1 0 23 9A11 5.5 0 1 0 1 9ZM4 9A8 3 0 1 0 20 9A8 3 0 1 0 4 9ZM1.5 13Q5 16 11 16V21Q4 20 3 18ZM22.5 13Q19 16 13 16V21Q20 20 21 18Z",
  // Twin currents with offset control rings.
  system:
    "M1 10Q4 9 5 7A4 4 0 0 1 12.8 6Q17 4 23 6Q17 6 13 9A4 4 0 0 1 5.6 9.5Q3 11 1 10ZM7.3 7.5A1.7 1.7 0 1 0 10.7 7.5A1.7 1.7 0 1 0 7.3 7.5ZM23 14Q20 15 19 17A4 4 0 0 1 11.2 18Q7 20 1 18Q7 18 11 15A4 4 0 0 1 18.4 14.5Q21 13 23 14ZM16.7 16.5A1.7 1.7 0 1 0 13.3 16.5A1.7 1.7 0 1 0 16.7 16.5Z",
  usage:
    "M3 17V11L7 9V15ZM10 14V5L14 3V12ZM17 12V8L21 6V12ZM2 21C9 20 11 12 23 15C14 15 10 24 2 21Z",
} as const;
