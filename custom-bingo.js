const CARDS_TO_GENERATE = 100; // This constant is no longer used here but kept for context.

const POOLS = {
  B: [1, 14, 22, 27, 35, 41, 48, 52, 60, 63, 5, 9, 70, 73, 18],
  I: [2, 6, 16, 21, 29, 33, 38, 44, 50, 55, 62, 67, 71, 12, 26],
  N: [3, 8, 17, 24, 31, 36, 42, 47, 53, 58, 64, 69, 74, 11, 20],
  G: [4, 10, 15, 23, 28, 34, 39, 45, 49, 56, 61, 66, 72, 19, 30],
  O: [7, 13, 25, 32, 37, 40, 46, 51, 54, 57, 59, 65, 68, 75, 43]
};

function shuffle(array) {
  return [...array].sort(() => Math.random() - 0.5);
}

function pick(pool, count) {
  return shuffle(pool).slice(0, count);
}

function generateCard() {
  return {
    B: pick(POOLS.B, 5),
    I: pick(POOLS.I, 5),
    N: pick(POOLS.N, 4), // center is FREE
    G: pick(POOLS.G, 5),
    O: pick(POOLS.O, 5)
  };
}

// Export the functions and POOLS for use in other modules
module.exports = {
  POOLS,
  shuffle,
  pick,
  generateCard
};
