import bcrypt from "bcrypt";

// Wrong attempts are limited per client address (see auth/passwordAttemptLimit
// and Better Auth's sign-in limit). A missing password is a wrong one, where
// bcrypt would throw.
export default function checkPassword(
  hashedPassword: string,
  password: unknown
) {
  return (
    typeof password === "string" &&
    !!password &&
    bcrypt.compareSync(password, hashedPassword)
  );
}
