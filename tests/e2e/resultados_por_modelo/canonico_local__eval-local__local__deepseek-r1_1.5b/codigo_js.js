function email(email) {
    // Check if input is null or undefined
    if (typeof email === 'undefined') {
        return 100;
    }

    // Check email length
    if (email.length < 10) {
        return 101;
    }

    // Split email into local and subject
    const [local, subject] = email.split('@');

    // Check subject validity
    if (!subject || !/[a-zA-Z]/.test(subject)) {
        return 102;
    }

    // Split local into first and last name
    const [first, last] = local.split('/');

    // Check first name validity
    if (!/[a-zA-Z]/.test(first[0])) {
        return