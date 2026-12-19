import * as Crypto from "expo-crypto";
import { customRandom, urlAlphabet } from "nanoid";

export const newThreadId = customRandom(urlAlphabet, 21, Crypto.getRandomBytes);

export const uuidv4 = () => Crypto.randomUUID();
